// JxtTap 2.0: Socket.IO live updates (API_CONTRACT.md section 6)
//
// Dashboards connect to the default namespace and receive everything.
// Driver apps connect to the "/drivers" namespace and join their route:
//   socket.emit('join', { routeId: 'R1' })  ->  room "route:R1"
// so they only receive alerts for their own route.
const { Server } = require('socket.io');

let io = null;

function init(httpServer) {
  io = new Server(httpServer, { cors: { origin: '*' } });

  io.on('connection', socket => {
    console.log(`Dashboard connected (${socket.id})`);
  });

  io.of('/drivers').on('connection', socket => {
    socket.on('join', payload => {
      const routeId = payload?.routeId;
      if (!routeId) return;
      for (const room of socket.rooms) {
        if (room.startsWith('route:')) socket.leave(room);
      }
      socket.join(`route:${routeId}`);
    });
  });

  return io;
}

// Send to every dashboard
function toDashboards(event, payload) {
  if (io) io.emit(event, payload);
}

// Send to drivers on one route only
function toRouteDrivers(routeId, event, payload) {
  if (io && routeId) io.of('/drivers').to(`route:${routeId}`).emit(event, payload);
}

module.exports = { init, toDashboards, toRouteDrivers };
