const fs = require('fs');
const path = require('path');
const pool = require('./index');

async function rollbackCongestion() {
  try {
    const sql = fs.readFileSync(
      path.join(__dirname, 'congestion-migration-down.sql'),
      'utf8',
    );
    console.log('Rolling back congestion migration...');
    await pool.query(sql);
    console.log('Congestion migration rolled back.');
  } catch (err) {
    console.error('Rollback failed:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

rollbackCongestion();
