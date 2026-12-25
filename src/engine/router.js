/**
 * Contextual UCB1 Multi-Armed Bandit & FrugalGPT Cost-Utility Router.
 *
 * Combines:
 * - Feature-based prompt task classification (`code`, `research`, `telemetry`, `synthesis`, `general`)
 * - Auer et al.'s UCB1 exploration bonus: alpha * sqrt(ln(N) / n_{arm,context})
 * - Scalarized cost & latency regularization (FrugalGPT / RouteLLM pattern):
 *     Score(m | c) = meanQuality + explorationBonus - lambdaCost * normCost - lambdaLat * normLat
 * - Confidence-gated cascade evaluation (`shouldEscalateCascade`)
 */

export const MODEL_PRIORS = Object.freeze({
  asmoss: { costPer1kUsd: 0.0, priorQuality: 0.74, priorLatencyMs: 280, isLocal: true },
  cortex: { costPer1kUsd: 0.0, priorQuality: 0.74, priorLatencyMs: 300, isLocal: true },
  muse: { costPer1kUsd: 0.0, priorQuality: 0.72, priorLatencyMs: 350, isLocal: true },
  openjarvis: { costPer1kUsd: 0.0, priorQuality: 0.75, priorLatencyMs: 380, isLocal: true },
  claude: { costPer1kUsd: 0.015, priorQuality: 0.94, priorLatencyMs: 1400, isLocal: false },
  gpt: { costPer1kUsd: 0.005, priorQuality: 0.89, priorLatencyMs: 950, isLocal: false },
  gemini: { costPer1kUsd: 0.0035, priorQuality: 0.88, priorLatencyMs: 780, isLocal: false },
  grok: { costPer1kUsd: 0.004, priorQuality: 0.84, priorLatencyMs: 650, isLocal: false },
});

export function classifyPromptTask(prompt = '') {
  const text = String(prompt || '').trim();
  const len = text.length;
  if (/\b(refactor|architect|debug|fix|test|patch|stack|typescript|javascript|python|sql|git|code)\b/i.test(text)) {
    return { taskClass: 'code', complexity: Math.min(1, 0.45 + len / 900) };
  }
  if (/\b(telemetry|latency|429|rate.?limit|circuit|metric|status|sweep|health)\b/i.test(text)) {
    return { taskClass: 'telemetry', complexity: Math.min(1, 0.25 + len / 900) };
  }
  if (/\b(research|analyze|compare|paper|architecture|synthesize|design|deep|explain)\b/i.test(text)) {
    return { taskClass: 'research', complexity: Math.min(1, 0.4 + len / 900) };
  }
  if (/\b(obsidian|note|vault|summarize|summary|draft|short|tldr)\b/i.test(text)) {
    return { taskClass: 'synthesis', complexity: Math.min(1, 0.2 + len / 900) };
  }
  return { taskClass: 'general', complexity: Math.min(1, 0.2 + len / 1000) };
}

/**
 * Evaluate heuristic confidence of a local/cascade candidate response (0..1).
 * Low confidence triggers FrugalGPT-style escalation to a frontier model.
 */
export function estimateResponseConfidence({ output = '', prompt = '' } = {}) {
  const cleanOut = String(output || '').trim();
  if (!cleanOut) return 0;
  if (/\b(i cannot|unable to|error:|not available|unclear|insufficient|failed)\b/i.test(cleanOut)) {
    return 0.28;
  }
  if (/\[.*shadow-adapter\]/i.test(cleanOut) || /offline standby/i.test(cleanOut)) {
    return 0.42;
  }
  const lenRatio = Math.min(1, cleanOut.length / Math.max(40, Math.min(260, String(prompt).length * 1.4)));
  return Number(Math.min(0.96, 0.55 + 0.41 * lenRatio).toFixed(3));
}

export class BanditRouter {
  constructor(initialSnapshot = null, { explorationAlpha = 0.28, emaDecay = 0.25 } = {}) {
    this.explorationAlpha = explorationAlpha;
    this.emaDecay = emaDecay;
    this.arms = new Map();
    if (initialSnapshot && typeof initialSnapshot === 'object') {
      this.hydrate(initialSnapshot);
    }
  }

  armKey(taskClass, armId) {
    return `${taskClass}::${armId}`;
  }

  getOrCreateArm(taskClass, armId) {
    const key = this.armKey(taskClass, armId);
    if (!this.arms.has(key)) {
      const prior = MODEL_PRIORS[armId] || { costPer1kUsd: 0.005, priorQuality: 0.75, priorLatencyMs: 900, isLocal: false };
      this.arms.set(key, {
        taskClass,
        armId,
        pulls: 0,
        successes: 0,
        failures: 0,
        meanQuality: prior.priorQuality,
        emaLatencyMs: prior.priorLatencyMs,
        lastUpdatedAt: null,
      });
    }
    return this.arms.get(key);
  }

  /**
   * Score candidate arms for a given prompt and policy using UCB1 + cost/latency regularization.
   */
  scoreCandidates({ prompt, candidates = [], policy = 'cost-saver' } = {}) {
    const { taskClass, complexity } = classifyPromptTask(prompt);
    const policyWeights = {
      'cost-saver': { lambdaCost: 18.0, lambdaLat: 0.08, bonusLocal: 0.14 },
      balanced: { lambdaCost: 9.0, lambdaLat: 0.10, bonusLocal: 0.06 },
      performance: { lambdaCost: 1.2, lambdaLat: 0.12, bonusLocal: 0.0 },
      'local-only': { lambdaCost: 50.0, lambdaLat: 0.10, bonusLocal: 0.45 },
      'claude-first': { lambdaCost: 2.0, lambdaLat: 0.06, bonusLocal: 0.0 },
    };
    const w = policyWeights[policy] || policyWeights.balanced;

    const armRecords = candidates.map((id) => this.getOrCreateArm(taskClass, id));
    const totalContextPulls = Math.max(
      1,
      armRecords.reduce((sum, a) => sum + a.pulls, 0)
    );

    const scored = armRecords.map((arm) => {
      const prior = MODEL_PRIORS[arm.armId] || { costPer1kUsd: 0.005, isLocal: false };
      const effectiveN = arm.pulls + 1;
      const ucbBonus = this.explorationAlpha * Math.sqrt(Math.log(totalContextPulls + 1) / effectiveN);
      const normCost = Math.min(1, prior.costPer1kUsd / 0.02);
      const normLat = Math.min(1, arm.emaLatencyMs / 2500);
      const complexityFit =
        taskClass === 'code' && arm.armId === 'claude'
          ? 0.14 * complexity
          : prior.isLocal && complexity < 0.45
            ? w.bonusLocal
            : 0;
      const claudePref = policy === 'claude-first' && arm.armId === 'claude' ? 0.25 : 0;

      const utility =
        arm.meanQuality +
        ucbBonus +
        complexityFit +
        claudePref -
        w.lambdaCost * normCost * 0.04 -
        w.lambdaLat * normLat;

      return {
        armId: arm.armId,
        taskClass,
        pulls: arm.pulls,
        meanQuality: Number(arm.meanQuality.toFixed(4)),
        emaLatencyMs: Math.round(arm.emaLatencyMs),
        ucbExplorationBonus: Number(ucbBonus.toFixed(4)),
        costPer1kUsd: prior.costPer1kUsd,
        isLocal: Boolean(prior.isLocal),
        utilityScore: Number(utility.toFixed(4)),
      };
    });

    scored.sort((a, b) => b.utilityScore - a.utilityScore);
    return {
      taskClass,
      complexity: Number(complexity.toFixed(3)),
      policy,
      ranked: scored,
      selected: scored[0] || null,
    };
  }

  /**
   * Update empirical quality & latency estimates after an execution completes.
   */
  recordOutcome({ prompt = '', taskClass = null, armId, success = true, latencyMs = 200, quality = null } = {}) {
    if (!armId) return null;
    const cls = taskClass || classifyPromptTask(prompt).taskClass;
    const arm = this.getOrCreateArm(cls, armId);
    const observedQuality =
      quality !== null && Number.isFinite(Number(quality))
        ? Math.max(0, Math.min(1, Number(quality)))
        : success
          ? Math.max(0.55, Math.min(0.98, 0.95 - Math.min(0.3, latencyMs / 15000)))
          : 0.1;

    arm.pulls += 1;
    if (success) arm.successes += 1;
    else arm.failures += 1;

    // Incremental sample mean with bounded recency decay once pulls > 10
    const stepSize = arm.pulls <= 10 ? 1 / arm.pulls : 0.12;
    arm.meanQuality = arm.meanQuality + stepSize * (observedQuality - arm.meanQuality);
    if (Number.isFinite(Number(latencyMs)) && Number(latencyMs) > 0) {
      arm.emaLatencyMs = (1 - this.emaDecay) * arm.emaLatencyMs + this.emaDecay * Number(latencyMs);
    }
    arm.lastUpdatedAt = new Date().toISOString();
    return { ...arm };
  }

  getSnapshot() {
    const armsList = Array.from(this.arms.values()).map((a) => ({
      ...a,
      meanQuality: Number(a.meanQuality.toFixed(4)),
      emaLatencyMs: Math.round(a.emaLatencyMs),
    }));
    armsList.sort((a, b) => b.pulls - a.pulls || a.armId.localeCompare(b.armId));
    return {
      algorithm: 'UCB1 + FrugalGPT Cost-Utility Regularization',
      explorationAlpha: this.explorationAlpha,
      totalArmsTracked: armsList.length,
      totalObservations: armsList.reduce((s, a) => s + a.pulls, 0),
      arms: armsList.slice(0, 32),
    };
  }

  hydrate(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.arms)) return;
    for (const item of snapshot.arms) {
      if (!item?.taskClass || !item?.armId) continue;
      this.arms.set(this.armKey(item.taskClass, item.armId), {
        taskClass: String(item.taskClass),
        armId: String(item.armId),
        pulls: Number(item.pulls) || 0,
        successes: Number(item.successes) || 0,
        failures: Number(item.failures) || 0,
        meanQuality: Number.isFinite(Number(item.meanQuality)) ? Number(item.meanQuality) : 0.75,
        emaLatencyMs: Number.isFinite(Number(item.emaLatencyMs)) ? Number(item.emaLatencyMs) : 500,
        lastUpdatedAt: item.lastUpdatedAt || null,
      });
    }
  }
}
