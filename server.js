import { createOrchestratorServer } from './src/app.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const { server } = await createOrchestratorServer({ host: HOST, port: PORT });

server.listen(PORT, HOST, () => {
  console.log(`SHADOW OS listening on http://${HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => {
      process.exit(0);
    });
  });
}
