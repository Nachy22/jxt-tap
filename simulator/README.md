# JxtTap 2.0 Simulator

Generates simulated minibus GPS pings and trip events (`tap`, `cash_fare`, `full`, `seats_available`, `incident`) from `data/routes.geojson` and sends them to the backend per `API_CONTRACT.md`.

## Usage

```bash
# Dry run (single tick, prints sample payloads without calling backend)
node index.js --dry-run --once

# Run continuously against local backend (default http://localhost:3000, every 5s)
node index.js

# Custom backend URL and interval
node index.js --url http://localhost:3000 --interval 3000
```
