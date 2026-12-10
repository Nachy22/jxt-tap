const fs = require('fs');
const path = require('path');
const pool = require('./index');

async function runMigration() {
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'hazard-migration.sql'), 'utf8');
    await pool.query(sql);
    console.log('Hazard + roughness tables created successfully!');
  } catch (err) {
    console.error('Hazard + roughness migration failed:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

runMigration();
