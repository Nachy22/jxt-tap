const http = require('http');
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const pool = require('./src/db');
const transactionRoutes = require('./src/routes/transactionRoutes');
const driverRoutes = require('./src/routes/driverRoutes');
const routeRoutes = require('./src/routes/routeRoutes');
const telemetryRoutes = require('./src/routes/telemetryRoutes');
const deviceRoutes = require('./src/routes/deviceRoutes');
const smsRoutes = require('./src/routes/smsRoutes');
const occupancyRoutes = require('./src/routes/occupancyRoutes');
const congestionRoutes = require('./src/routes/congestionRoutes');
const hazardRoutes = require('./src/routes/hazardRoutes');
const visibilityRoutes = require('./src/routes/visibilityRoutes');
const realtime = require('./src/realtime');
const network = require('./src/services/network');
const congestion = require('./src/services/congestion');
const hazards = require('./src/services/hazards');
const visibility = require('./src/services/visibility');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Health check
app.get('/', (req, res) => {
  res.json({ message: 'Tap Tap Send API is running ' });
});

app.use('/transactions', transactionRoutes);
app.use('/driver', driverRoutes);
app.use('/routes', routeRoutes);

// JxtTap 2.0: GPS pings, trip events and dashboard data (see API_CONTRACT.md)
app.use('/api/v1', telemetryRoutes);
app.use('/api/v1', deviceRoutes);
app.use('/api/v1', smsRoutes);
app.use('/api/v1', occupancyRoutes);
app.use('/api/v1', congestionRoutes);
app.use('/api/v1', hazardRoutes);
app.use('/api/v1', visibilityRoutes);

// JxtTap 2.0: load routes.geojson and start live updates (Socket.IO)
network.load();
const server = http.createServer(app);
realtime.init(server);

// Test database connection, then start congestion detection
pool.query('SELECT NOW()', (err, res) => {
  if (err) {
    console.error('Database connection failed:', err);
  } else {
    console.log('Database connected successfully:', res.rows[0]);
    const schedulerMode = process.env.CONGESTION_SCHEDULER || 'inline'; // inline | external | off
    if (schedulerMode === 'inline') congestion.start();
    else console.log(`Congestion scheduler: ${schedulerMode}`);
    hazards.start();
    visibility.start();
  }
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
