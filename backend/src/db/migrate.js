const fs = require('fs');
const path = require('path');
const pool = require('./index');

async function runMigration() {
  try {
    const sql = fs.readFileSync(
      path.join(__dirname, 'migrations.sql'),
      'utf8',
    );
    const occupancySql = fs.readFileSync(
      path.join(__dirname, 'occupancy-migration.sql'),
      'utf8',
    );
    const congestionSql = fs.readFileSync(
      path.join(__dirname, 'congestion-migration.sql'),
      'utf8',
    );
    const hazardSql = fs.readFileSync(
      path.join(__dirname, 'hazard-migration.sql'),
      'utf8',
    );

    console.log('Running migrations...');
    await pool.query(sql);
    await pool.query(occupancySql);
    await pool.query(congestionSql);
    await pool.query(hazardSql);
    console.log('All tables created successfully!');
  } catch (err) {
    console.error('Migration failed:', err);
  } finally {
    await pool.end();
  }
}

runMigration();