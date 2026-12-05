# JxtTap 2.0 Mobility Dashboard

Displays live minibus positions, road segment congestion, alerts, busy stops, and peak hours per `API_CONTRACT.md` sections 5, 6, and 8.

## Running

Serve the `dashboard/` directory with any static HTTP server (e.g. Python or Node):

```bash
cd dashboard
python -m http.server 8080
```

Then open `http://localhost:8080`.

- **Mock Mode (default):** Loads sample JSON files from `dashboard/mock/` (no backend required).
- **Live Mode:** Switch **Source** to **Live Backend** and enter the backend URL (default `http://localhost:3000`), or open `http://localhost:8080?mode=live&api=http://localhost:3000`.
