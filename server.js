import { createApp } from './app.js';
import { openStore } from './data-store.js';

try {
  const db = await openStore();
  const port = Number(process.env.PORT) || 3000;
  const server = createApp(db).listen(port, () => console.log('Tasker: http://localhost:' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(async () => { await db.close(); process.exit(0); }));
  }
} catch (error) {
  console.error('Tasker could not connect to its configured database:', error.code || error.name);
  process.exitCode = 1;
}
