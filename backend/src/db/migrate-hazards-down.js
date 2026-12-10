const fs = require('fs');
const path = require('path');
const pool = require('./index');

async function runMigrationDown() {
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'hazard-migration-down.sql'), 'utf8');
    await pool.query(sql);
    console.log('Hazard + roughness tables dropped successfully!');
  } catch (err) {
    console.error('Hazard + roughness rollback failed:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

runMigrationDown();
