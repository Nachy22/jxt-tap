const fs = require('fs');
const path = require('path');
const pool = require('./index');

async function rollbackOccupancy() {
  try {
    const sql = fs.readFileSync(
      path.join(__dirname, 'occupancy-migration-down.sql'),
      'utf8',
    );
    console.log('Rolling back occupancy migration...');
    await pool.query(sql);
    console.log('Occupancy migration rolled back.');
  } catch (err) {
    console.error('Rollback failed:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

rollbackOccupancy();
