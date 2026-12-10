const pool = require('./src/db');
const network = require('./src/services/network');
const congestion = require('./src/services/congestion');

network.load();
pool.query('SELECT NOW()', err => {
  if (err) {
    console.error('Database connection failed:', err);
    process.exit(1);
  }
  congestion.start();
});

function shutdown() {
  congestion.stop();
  pool.end().finally(() => process.exit(0));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
