export const FORBIDDEN_LEGACY_PATTERNS = [
  { label: 'JARVIS', regex: /\bJARVIS\b/i },
  { label: 'Alan', regex: /\bAlan\b/i },
  { label: 'Paris', regex: /\bParis\b/i },
  { label: 'iTunes', regex: /\biTunes\b/i },
  { label: 'uTorrent', regex: /\buTorrent\b/i },
  { label: 'µTorrent', regex: /µTorrent/i },
  { label: 'Joigny-sur-Meuse', regex: /\bJoigny-sur-Meuse\b/i },
  { label: 'Blue Marlin', regex: /\bBlue Marlin\b/i },
  { label: 'MASTER-PC', regex: /\bMASTER-PC\b/i },
  { label: 'Antigravity', regex: /\bAntigravity\b/i },
  { label: 'Agent Orchestrator OS', regex: /\bAgent Orchestrator OS\b/i },
];

export function findForbiddenLegacyTerms(text) {
  const source = String(text || '');
  const hits = [];
  for (const { label, regex } of FORBIDDEN_LEGACY_PATTERNS) {
    const m = source.match(regex);
    if (m) {
      hits.push({ label, match: m[0] });
    }
  }
  return hits;
}

export async function auditHudZones(page) {
  return page.evaluate(`(() => {
    const W = window.innerWidth;
    const H = window.innerHeight;

    const isVisible = (el) => {
      if (!el) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        if (cur.getAttribute('aria-hidden') === 'true') return false;
        cur = cur.parentElement;
      }
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0 && r.left < W && r.top < H;
    };

    const visibleElements = Array.from(document.querySelectorAll('body *')).filter(isVisible);
    const leafTextEls = visibleElements.filter((el) => {
      const hasDirectText = Array.from(el.childNodes).some(
        (n) => n.nodeType === 3 && n.textContent.trim().length > 0
      );
      return hasDirectText;
    });

    const inRegion = (el, xMin, xMax, yMin, yMax) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return cx >= xMin * W && cx <= xMax * W && cy >= yMin * H && cy <= yMax * H;
    };

    // Zone 1: Top-Left SHADOW badge/header
    const zone1Els = leafTextEls.filter(
      (el) => inRegion(el, 0, 0.36, 0, 0.28) && /SHADOW/i.test(el.textContent || '')
    );

    // Zone 2: Top-Center tabs/feed
    const zone2Controls = visibleElements.filter(
      (el) =>
        inRegion(el, 0.14, 0.86, 0, 0.36) &&
        (/^(button|a|input|select|textarea)$/i.test(el.tagName) ||
          el.getAttribute('role') === 'tab' ||
          /COMMAND|CLAUDE|MUSE|GPT|GROK|REPOS|MCP|SKILLS|RUNS/i.test(el.textContent || ''))
    );

    // Zone 3: Top-Right date / ONLINE badge
    const zone3Els = leafTextEls.filter(
      (el) =>
        inRegion(el, 0.64, 1.0, 0, 0.28) &&
        /(ONLINE|MON|TUE|WED|THU|FRI|SAT|SUN|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|\d{1,2})/i.test(
          el.textContent || ''
        )
    );

    // Zone 4: Left rail
    const zone4Els = visibleElements.filter(
      (el) =>
        inRegion(el, 0, 0.33, 0.14, 0.90) &&
        (el.tagName.toLowerCase() === 'svg' ||
          el.tagName.toLowerCase() === 'button' ||
          leafTextEls.includes(el))
    );

    // Zone 5: Center radial SVG core
    const centerSvgs = visibleElements
      .filter((el) => el.tagName.toLowerCase() === 'svg' && inRegion(el, 0.22, 0.78, 0.18, 0.86))
      .map((svg) => {
        const r = svg.getBoundingClientRect();
        const vb = svg.getAttribute('viewBox') || '';
        const textNodes = Array.from(svg.querySelectorAll('text'))
          .map((t) => (t.textContent || '').trim())
          .filter(Boolean);
        return {
          id: svg.id || null,
          width: r.width,
          height: r.height,
          viewBox: vb,
          squareEnough: Math.abs(r.width - r.height) <= 45 || /0\s+0\s+600\s+600/.test(vb),
          textCount: textNodes.length,
          sampleTexts: textNodes.slice(0, 12),
        };
      })
      .filter((s) => s.width >= 180 && s.height >= 180);

    // Zone 6: Right panel (4 bots + queue/status)
    const zone6Text = leafTextEls
      .filter((el) => inRegion(el, 0.58, 1.0, 0.10, 0.92))
      .map((el) => (el.textContent || '').trim())
      .join(' ');
    const botsInRightPanel = ['Claude', 'Muse', 'GPT', 'Grok', 'Gemini'].filter((name) =>
      new RegExp('\\\\b' + name + '\\\\b', 'i').test(zone6Text)
    );

    // Zone 7: Bottom dock & bar
    const zone7Els = visibleElements.filter(
      (el) =>
        inRegion(el, 0, 1.0, 0.76, 1.0) &&
        (el.tagName.toLowerCase() === 'button' ||
          el.tagName.toLowerCase() === 'svg' ||
          el.tagName.toLowerCase() === 'canvas' ||
          leafTextEls.includes(el))
    );

    return {
      viewport: { width: W, height: H },
      zones: {
        zone1TopLeft: { ok: zone1Els.length > 0, count: zone1Els.length },
        zone2TopCenter: { ok: zone2Controls.length >= 2, count: zone2Controls.length },
        zone3TopRight: { ok: zone3Els.length > 0, count: zone3Els.length },
        zone4LeftRail: { ok: zone4Els.length >= 2, count: zone4Els.length },
        zone5CenterCore: {
          ok: centerSvgs.some((s) => s.squareEnough),
          svgs: centerSvgs,
        },
        zone6RightPanel: {
          ok: botsInRightPanel.length === 5,
          botsFound: botsInRightPanel,
        },
        zone7BottomBar: { ok: zone7Els.length >= 2, count: zone7Els.length },
      },
    };
  })()`);
}

export async function auditHudLayout(page) {
  return page.evaluate(`(() => {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const scrollWidth = document.documentElement.scrollWidth;

    const isElementActive = (el) => {
      if (!el || el.nodeType !== 1) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
          return false;
        }
        if (cur.getAttribute('aria-hidden') === 'true') return false;
        cur = cur.parentElement;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return false;
      if (r.right <= 0 || r.left >= W || r.bottom <= 0 || r.top >= H) return false;

      // Exclude items scrolled completely out of an overflow scroll ancestor
      let p = el.parentElement;
      while (p && p !== document.body && p !== document.documentElement) {
        const pst = getComputedStyle(p);
        if (/(auto|scroll|hidden)/.test(pst.overflowY) || /(auto|scroll|hidden)/.test(pst.overflowX)) {
          const pr = p.getBoundingClientRect();
          if (r.bottom <= pr.top + 1 || r.top >= pr.bottom - 1 || r.right <= pr.left + 1 || r.left >= pr.right - 1) {
            return false;
          }
        }
        p = p.parentElement;
      }
      return true;
    };

    const candidates = [];
    const all = Array.from(document.querySelectorAll('body *'));
    for (const el of all) {
      if (el.closest('svg')) continue;
      if (!isElementActive(el)) continue;
      const tag = el.tagName.toLowerCase();
      const isControl = ['button', 'input', 'select', 'textarea', 'a'].includes(tag);
      const hasDirectText = Array.from(el.childNodes).some(
        (n) => n.nodeType === 3 && n.textContent.trim().length > 0
      );
      if (!isControl && !hasDirectText) continue;
      const r = el.getBoundingClientRect();
      const rawRect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };

      // Clamp visual collision rect against all overflow-clipping/scrolling ancestors
      let left = rawRect.left;
      let top = rawRect.top;
      let right = rawRect.right;
      let bottom = rawRect.bottom;
      let p = el.parentElement;
      while (p && p !== document.body && p !== document.documentElement) {
        const pst = getComputedStyle(p);
        const clipX = /(auto|scroll|hidden|clip)/.test(pst.overflowX);
        const clipY = /(auto|scroll|hidden|clip)/.test(pst.overflowY);
        if (clipX || clipY) {
          const pr = p.getBoundingClientRect();
          if (clipX) {
            left = Math.max(left, pr.left);
            right = Math.min(right, pr.right);
          }
          if (clipY) {
            top = Math.max(top, pr.top);
            bottom = Math.min(bottom, pr.bottom);
          }
        }
        p = p.parentElement;
      }
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      if (width <= 1 || height <= 1) continue;

      candidates.push({
        el,
        rect: { left, top, right, bottom, width, height },
        rawRect,
        label: (el.innerText || el.value || el.getAttribute('aria-label') || tag).trim().slice(0, 40),
      });
    }

    const computeOverlap = (a, b) => {
      const xOverlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const yOverlap = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (xOverlap <= 3 || yOverlap <= 3) return null;
      const interArea = xOverlap * yOverlap;
      const minArea = Math.min(a.width * a.height, b.width * b.height);
      const ratio = minArea > 0 ? interArea / minArea : 0;
      if (ratio > 0.15) {
        return { xOverlap, yOverlap, ratio };
      }
      return null;
    };

    const textCollisions = [];
    for (let i = 0; i < candidates.length; i += 1) {
      for (let j = i + 1; j < candidates.length; j += 1) {
        const A = candidates[i];
        const B = candidates[j];
        if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
        const ov = computeOverlap(A.rect, B.rect);
        if (ov) {
          textCollisions.push({
            a: A.label,
            b: B.label,
            ratio: Number(ov.ratio.toFixed(3)),
          });
        }
      }
    }

    // Check SVG <text> nodes separately
    const svgTexts = Array.from(document.querySelectorAll('svg text'))
      .filter((t) => isElementActive(t) && (t.textContent || '').trim().length > 0)
      .map((t) => {
        const r = t.getBoundingClientRect();
        return {
          el: t,
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          label: (t.textContent || '').trim().slice(0, 30),
        };
      });

    const svgCollisions = [];
    for (let i = 0; i < svgTexts.length; i += 1) {
      for (let j = i + 1; j < svgTexts.length; j += 1) {
        const A = svgTexts[i];
        const B = svgTexts[j];
        if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
        const ov = computeOverlap(A.rect, B.rect);
        if (ov) {
          svgCollisions.push({
            a: A.label,
            b: B.label,
            ratio: Number(ov.ratio.toFixed(3)),
          });
        }
      }
    }

    // Check clipped non-ellipsized interactive labels/headers (self or overflow: hidden ancestor)
    const clippedElements = [];
    for (const c of candidates) {
      const tag = c.el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') continue;
      const st = getComputedStyle(c.el);
      if (st.textOverflow === 'ellipsis') continue;
      if (st.overflowX === 'hidden' && c.el.clientWidth > 0 && c.el.scrollWidth > c.el.clientWidth + 6) {
        clippedElements.push({
          label: c.label,
          scrollWidth: c.el.scrollWidth,
          clientWidth: c.el.clientWidth,
        });
        continue;
      }

      let anc = c.el.parentElement;
      while (anc && anc !== document.body && anc !== document.documentElement) {
        const ast = getComputedStyle(anc);
        if (ast.textOverflow === 'ellipsis') break;
        if (ast.overflowX === 'hidden' && anc.clientWidth > 0) {
          const ar = anc.getBoundingClientRect();
          const isVerticalScroll = ast.overflowY === 'auto' || ast.overflowY === 'scroll';
          const isPartiallyScrolledOutVertically =
            isVerticalScroll && (c.rawRect.bottom > ar.bottom + 2 || c.rawRect.top < ar.top - 2);
          if (!isPartiallyScrolledOutVertically && (c.rawRect.right > ar.right + 6 || c.rawRect.left < ar.left - 6)) {
            clippedElements.push({
              label: c.label,
              scrollWidth: Math.round(c.rawRect.width),
              clientWidth: Math.round(ar.width),
              ancestorOverflow: true,
            });
            break;
          }
        }
        anc = anc.parentElement;
      }
    }

    const horizontalOverflow = scrollWidth > W + 2;
    return {
      ok:
        !horizontalOverflow &&
        textCollisions.length === 0 &&
        svgCollisions.length === 0 &&
        clippedElements.length === 0,
      innerWidth: W,
      innerHeight: H,
      scrollWidth,
      horizontalOverflow,
      textCollisions,
      svgCollisions,
      clippedElements,
      inspectedCount: candidates.length,
    };
  })()`);
}

export async function dispatchHudPrompt(page, { target = 'claude', prompt }) {
  const prep = await page.evaluate(`((targetArg) => {
    const isVis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 5 && r.height > 5;
    };

    const inputs = Array.from(document.querySelectorAll('textarea, input[type="text"], input:not([type]), input[type="search"]'))
      .filter(isVis);
    const promptInput =
      inputs.find((el) => /prompt|command|dispatch|message|ask|task/i.test((el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.name || '') + ' ' + (el.id || ''))) ||
      inputs[0];
    if (!promptInput) return { ok: false, reason: 'No visible prompt input found' };

    const submitRegex = /send|dispatch|prompt|run|execute|submit/i;
    const isSubmitCandidate = (b) => {
      if (!isVis(b)) return false;
      if (b.getAttribute('role') === 'tab' || b.closest('nav')) return false;
      const txt = (b.innerText || b.getAttribute('aria-label') || '').trim();
      return submitRegex.test(txt);
    };

    let container = promptInput.closest('form') || null;
    if (container && !Array.from(container.querySelectorAll('button')).some(isSubmitCandidate)) {
      container = null;
    }
    if (!container) {
      let cur = promptInput.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (Array.from(cur.querySelectorAll('button')).some(isSubmitCandidate)) {
          container = cur;
          break;
        }
        cur = cur.parentElement;
      }
    }
    if (!container) {
      container = promptInput.closest('section') || document.body;
    }

    const containerSelects = Array.from(container.querySelectorAll('select')).filter(isVis);
    const selects = containerSelects.length > 0 ? containerSelects : Array.from(document.querySelectorAll('select')).filter(isVis);
    const targetSelect =
      selects.find((sel) => {
        const opts = Array.from(sel.options).map((o) => (o.value + ' ' + o.text).toLowerCase());
        return opts.some((t) => t.includes('claude')) && opts.some((t) => t.includes('grok'));
      }) || selects[0];

    const isBroadcast = /^(all|broadcast|all-4|all4)$/i.test(targetArg);
    const targetRegex = isBroadcast
      ? /all\\s*4|broadcast|orchestrate|all\\s*bots|^all$/i
      : new RegExp('^' + targetArg + '$|' + targetArg, 'i');

    if (targetSelect) {
      const opt = Array.from(targetSelect.options).find((o) =>
        targetRegex.test((o.value || '') + ' ' + (o.textContent || ''))
      );
      if (opt) {
        targetSelect.value = opt.value;
        targetSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else {
      const getTargetLabel = (b) =>
        (
          b.innerText ||
          b.getAttribute('aria-label') ||
          b.value ||
          (b.labels && b.labels[0] && b.labels[0].innerText) ||
          ''
        ).trim();
      const isNonTabNonNav = (b) => b.getAttribute('role') !== 'tab' && !b.closest('nav');
      const matchesTarget = (b) => isVis(b) && targetRegex.test(getTargetLabel(b));

      const containerTargets = Array.from(
        container.querySelectorAll('button, [role="radio"], input[type="radio"]')
      ).filter((b) => isNonTabNonNav(b) && matchesTarget(b));

      const docNonTabTargets =
        containerTargets.length > 0
          ? containerTargets
          : Array.from(document.querySelectorAll('button, [role="radio"], input[type="radio"]')).filter(
              (b) => isNonTabNonNav(b) && matchesTarget(b)
            );

      const fallbackTargets =
        docNonTabTargets.length > 0
          ? docNonTabTargets
          : Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], input[type="radio"]')).filter(
              matchesTarget
            );

      if (fallbackTargets[0]) fallbackTargets[0].click();
    }

    const buttons = Array.from(container.querySelectorAll('button')).filter(isSubmitCandidate);
    const allButtons = Array.from(document.querySelectorAll('button')).filter(isVis);
    const submitBtn =
      buttons.find((b) => /\b(send|submit|run|execute)\b/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())) ||
      buttons[0] ||
      allButtons.find(
        (b) =>
          b.getAttribute('role') !== 'tab' &&
          !b.closest('nav') &&
          /send|dispatch|submit/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
      );

    if (!submitBtn) return { ok: false, reason: 'No visible send/dispatch button found' };

    document.querySelectorAll('[data-e2e-prompt-input]').forEach((el) => el.removeAttribute('data-e2e-prompt-input'));
    document.querySelectorAll('[data-e2e-prompt-submit]').forEach((el) => el.removeAttribute('data-e2e-prompt-submit'));
    promptInput.setAttribute('data-e2e-prompt-input', '1');
    submitBtn.setAttribute('data-e2e-prompt-submit', '1');
    return { ok: true };
  })(${JSON.stringify(target)})`);

  if (!prep || !prep.ok) {
    throw new Error(`Unable to locate HUD prompt controls: ${prep?.reason || 'unknown'}`);
  }

  await page.type('[data-e2e-prompt-input="1"]', prompt, { clear: true });
  await page.click('[data-e2e-prompt-submit="1"]');
}

export async function openBotInspector(page, botName) {
  const clicked = await page.evaluate(`((botNameArg) => {
    const isVis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 5 && r.height > 5;
    };
    const botRe = new RegExp('\\\\b' + botNameArg + '\\\\b', 'i');
    const targetLower = String(botNameArg || '').toLowerCase();
    const otherBotRes = ['claude', 'muse', 'gpt', 'grok', 'gemini']
      .filter((n) => n !== targetLower)
      .map((n) => new RegExp('\\\\b' + n + '\\\\b', 'i'));

    const isInspectBtn = (b) => {
      if (!isVis(b)) return false;
      const txt = (b.innerText || b.getAttribute('aria-label') || '').trim();
      return /config|inspect|settings|edit|detail/i.test(txt);
    };

    const headingSelector =
      'h1, h2, h3, h4, header, strong, legend, [class*="title"], [class*="name"], [class*="header"]';
    const getHeadingInfo = (el) => {
      const headings = Array.from(el.querySelectorAll(headingSelector)).filter(isVis);
      if (headings.length === 0) return null;
      const headingText = headings.map((h) => (h.innerText || '').trim()).join(' ');
      return {
        matchesTarget: botRe.test(headingText),
        otherCount: otherBotRes.filter((re) => re.test(headingText)).length,
      };
    };

    document.querySelectorAll('[data-e2e-inspect-trigger]').forEach((el) => el.removeAttribute('data-e2e-inspect-trigger'));

    const dataBotContainer = Array.from(document.querySelectorAll('[data-bot], [data-agent]')).find((el) => {
      if (!isVis(el)) return false;
      const val = (el.getAttribute('data-bot') || el.getAttribute('data-agent') || '').toLowerCase();
      return val === targetLower;
    });
    if (dataBotContainer) {
      const dataBtn = Array.from(dataBotContainer.querySelectorAll('button, [role="button"]')).find(isInspectBtn);
      if (dataBtn) {
        dataBtn.setAttribute('data-e2e-inspect-trigger', '1');
        return true;
      }
      dataBotContainer.setAttribute('data-e2e-inspect-trigger', '1');
      return true;
    }

    const findBoundedCardForButton = (btn) => {
      let el = btn.parentElement;
      while (el && el !== document.body && el !== document.documentElement) {
        const r = el.getBoundingClientRect();
        if (r.width >= 520 || r.height >= 320) break;

        const dataBot = (el.getAttribute('data-bot') || el.getAttribute('data-agent') || '').toLowerCase();
        if (dataBot) {
          return dataBot === targetLower ? el : null;
        }
        if (el.querySelectorAll('[data-bot], [data-agent]').length > 1) {
          break;
        }
        if (el.tagName === 'FORM') {
          return null;
        }

        const txt = el.innerText || '';
        const headingInfo = getHeadingInfo(el);
        const inspectBtnCount = Array.from(el.querySelectorAll('button, [role="button"]')).filter(isInspectBtn).length;
        if (inspectBtnCount > 1) {
          if (!headingInfo || !headingInfo.matchesTarget || headingInfo.otherCount >= 1) {
            break;
          }
        }

        if (headingInfo) {
          if (headingInfo.otherCount >= 2) {
            break;
          }
          if (headingInfo.otherCount >= 1 && !headingInfo.matchesTarget) {
            return null;
          }
          if (headingInfo.matchesTarget) {
            return el;
          }
        } else if (botRe.test(txt) && otherBotRes.every((re) => !re.test(txt))) {
          return el;
        }
        el = el.parentElement;
      }
      return null;
    };

    const explicitBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isInspectBtn(b)) return false;
      return Boolean(findBoundedCardForButton(b));
    });

    if (explicitBtns[0]) {
      explicitBtns[0].setAttribute('data-e2e-inspect-trigger', '1');
      return true;
    }

    const cardEls = Array.from(document.querySelectorAll('[data-bot], [data-agent], article, section, div, button'))
      .filter((el) => {
        if (!isVis(el)) return false;
        const dataBot = (el.getAttribute('data-bot') || el.getAttribute('data-agent') || '').toLowerCase();
        if (dataBot && dataBot !== targetLower) return false;
        if (el.querySelectorAll('[data-bot], [data-agent]').length > 1) return false;
        const r = el.getBoundingClientRect();
        if (r.left <= window.innerWidth * 0.55 || r.width >= 520 || r.height >= 320) return false;
        const txt = el.innerText || '';
        if (!botRe.test(txt)) return false;
        const headingInfo = getHeadingInfo(el);
        if (headingInfo) {
          if (headingInfo.otherCount >= 2) return false;
          if (headingInfo.otherCount >= 1 && !headingInfo.matchesTarget) return false;
        }
        const inspectBtnCount = Array.from(el.querySelectorAll('button, [role="button"]')).filter(isInspectBtn).length;
        if (inspectBtnCount > 1 && (!headingInfo || !headingInfo.matchesTarget || headingInfo.otherCount >= 1)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aData = (a.getAttribute('data-bot') || a.getAttribute('data-agent') || '').toLowerCase() === targetLower ? 1 : 0;
        const bData = (b.getAttribute('data-bot') || b.getAttribute('data-agent') || '').toLowerCase() === targetLower ? 1 : 0;
        if (aData !== bData) return bData - aData;
        const aHead = getHeadingInfo(a);
        const bHead = getHeadingInfo(b);
        const aHeadScore = aHead && aHead.matchesTarget && aHead.otherCount === 0 ? 1 : 0;
        const bHeadScore = bHead && bHead.matchesTarget && bHead.otherCount === 0 ? 1 : 0;
        if (aHeadScore !== bHeadScore) return bHeadScore - aHeadScore;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
    if (cardEls[0]) {
      cardEls[0].setAttribute('data-e2e-inspect-trigger', '1');
      return true;
    }
    return false;
  })(${JSON.stringify(botName)})`);

  if (!clicked) {
    throw new Error(`Could not find bot card or inspector trigger for ${botName}`);
  }

  await page.click('[data-e2e-inspect-trigger="1"]');

  await page.waitForFunction(
    `(() => {
      const botRe = new RegExp(${JSON.stringify('\\b' + botName + '\\b')}, 'i');
      const overlays = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, dialog, .drawer, .inspector, .modal'));
      return overlays.some((el) => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 120 && r.height > 120 && botRe.test(el.innerText || '');
      });
    })()`,
    { timeoutMs: 5000 }
  );
}

export async function openRepoModal(page) {
  const found = await page.evaluate(`(() => {
    const isVis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 5 && r.height > 5;
    };
    const btns = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]')).filter((b) => {
      if (!isVis(b)) return false;
      const txt = (b.innerText || b.getAttribute('aria-label') || '').trim();
      return /repo|clone|workspace/i.test(txt);
    });
    const preferred =
      btns.find((b) => /clone|workspace|repo modal|open repo/i.test(b.innerText || '')) || btns[0];
    if (!preferred) return false;
    document.querySelectorAll('[data-e2e-repo-trigger]').forEach((el) => el.removeAttribute('data-e2e-repo-trigger'));
    preferred.setAttribute('data-e2e-repo-trigger', '1');
    return true;
  })()`);

  if (!found) {
    throw new Error('Could not find REPOS / CLONE trigger in HUD');
  }
  await page.click('[data-e2e-repo-trigger="1"]');

  await page.waitForFunction(
    `(() => {
      const inputs = Array.from(document.querySelectorAll('input, textarea'));
      return inputs.some((el) => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (st.display === 'none' || st.visibility === 'hidden' || r.width < 80) return false;
        const hint = (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.name || '') + ' ' + (el.id || '');
        return /repo|github|owner|url|clone/i.test(hint);
      });
    })()`,
    { timeoutMs: 5000 }
  );
}

export async function closeActiveOverlay(page) {
  const hasCloseBtn = await page.evaluate(`(() => {
    const isVis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 5 && r.height > 5;
    };
    document.querySelectorAll('[data-e2e-overlay-close]').forEach((el) => el.removeAttribute('data-e2e-overlay-close'));
    const containers = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, dialog, .drawer, .inspector, .modal')).filter(isVis);
    for (const c of containers) {
      const btn = Array.from(c.querySelectorAll('button')).find((b) =>
        isVis(b) && /^(×|x|close|cancel|done|esc)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
      );
      if (btn) {
        btn.setAttribute('data-e2e-overlay-close', '1');
        return true;
      }
    }
    return false;
  })()`);

  if (hasCloseBtn) {
    await page.click('[data-e2e-overlay-close="1"]');
  } else {
    await page.pressKey('Escape');
  }
  await new Promise((r) => setTimeout(r, 150));
}
