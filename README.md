# PulseAttend

**Turnkey, system-agnostic biometric attendance & automated alert platform.**

PulseAttend connects the biometric terminals an organization already owns to a live cloud dashboard, applies configurable shift / grace / absent rules automatically, and delivers a clean morning attendance pulse plus late and absent alerts to management on **Microsoft Teams** and **WhatsApp**. It is handed over as a complete package and works **irrespective of the systems an organization already runs** — no hardware replacement, no manual Excel exports, no chasing.

- Zero-dependency **Node.js** server (no npm install needed)
- Real **ZKTeco / eSSL ADMS ("iclock") push** receiver at \`/iclock/cdata\`
- Persistent JSON storage (\`/home/data/pulseattend.json\` on Azure App Service)
- Editable employee roster with **bulk CSV import**
- Configurable **shift start, grace window and absent roll-call cutoff**
- Built-in **morning timeline simulator** to demo the full flow without a device
- **Teams Workflow / Webhook** and **WhatsApp Cloud API** alerts (runs in safe Sandbox Mode until channels are connected)
- Optional **SQL Server / ERP sync** script so local systems keep their own copy of the data

## Where it is useful

| Sector | Typical use |
| --- | --- |
| Corporate offices | Daily in-time tracking, late-arrival alerts to HR, morning attendance summary for management |
| Schools & colleges | Staff reporting times, absent-staff roll-call before classes start |
| Hospitals & clinics | Shift-based attendance for doctors, nurses and support staff across departments |
| Manufacturing plants | Gate / shop-floor biometric punches synced to the plant's ERP or payroll database |
| Multi-branch teams | One dashboard and one alert channel across branches and devices |

## How it works

1. **Biometric check-in** — an employee punches on the existing ZKTeco / eSSL terminal.
2. **Instant cloud sync** — the terminal pushes the punch in real time to PulseAttend over the ADMS protocol.
3. **Smart shift engine** — PulseAttend classifies each first punch of the day as **On Time**, **Grace** or **Late**, and marks employees with no punch by the cutoff as **Absent**.
4. **Management alerts** — late arrivals trigger an instant alert; at the roll-call time (default **09:45 AM IST**) a summary with the absent list and present/absent counts goes to the **Management / HR Lead** on Teams and WhatsApp.

Default rules (fully editable in the dashboard): shift start **09:00**, grace **15 min** (on time / grace until 09:15), absent roll-call **09:45**.

## How to implement / integrate

### 1. Point the biometric terminal to PulseAttend
On the ZKTeco / eSSL device, open **Comm → Cloud Server Setting / ADMS** and set:

- **Server address:** your PulseAttend host, e.g. \`pulseattend-demo.azurewebsites.net\`
- **Server port:** \`443\` (HTTPS) or \`80\` (HTTP)
- Enable **domain name** if you use a hostname

The device performs a handshake (\`GET /iclock/cdata?SN=<serial>&options=all\`) and pushes attendance logs (\`POST /iclock/cdata?SN=<serial>&table=ATTLOG\`). Test it from any terminal:

\`\`\`bash
# Handshake
curl "https://<your-app>.azurewebsites.net/iclock/cdata?SN=GATE-01&options=all"

# Push a punch (tab-separated: PIN, timestamp, status, verify)
curl -X POST "https://<your-app>.azurewebsites.net/iclock/cdata?SN=GATE-01&table=ATTLOG" \
  -H "Content-Type: text/plain" \
  --data-binary $'1003\t2026-12-18 09:26:10\t0\t1'
\`\`\`

The employee **PIN** on the device must match the PIN in the PulseAttend roster.

### 2. Deploy to Azure App Service or any Node.js host
\`\`\`bash
git clone https://github.com/ManimaranRepos/pulseattend.git
cd pulseattend
npm start          # listens on PORT (default 8080)
\`\`\`

On **Azure App Service (Linux, Node 20 LTS)** deploy the folder as-is and set the app setting:

\`\`\`
DATA_FILE=/home/data/pulseattend.json
SCM_DO_BUILD_DURING_DEPLOYMENT=false
\`\`\`

\`/home\` is persistent on App Service, so the roster, rules and logs survive restarts. On other hosts, set \`DATA_FILE\` to any writable path (defaults to \`./data/pulseattend.json\`).

### 3. Optional: sync to local SQL Server / ERP
Run the sanitized template [\`scripts/sync-sql.ps1\`](scripts/sync-sql.ps1) on a machine that can reach your SQL Server. It reads \`/api/state\` and upserts every punch into \`dbo.PulseAttendLog\`, which payroll, ERP or HR systems can read directly.

\`\`\`powershell
$env:PULSEATTEND_URL = "https://<your-app>.azurewebsites.net"
$env:PULSEATTEND_SQL = "Server=<sql-host>;Database=<database>;Integrated Security=True;TrustServerCertificate=True;"
.\scripts\sync-sql.ps1              # one-off sync
.\scripts\sync-sql.ps1 -Loop        # sync every 5 minutes
\`\`\`

Schedule it with Windows Task Scheduler for continuous sync. Connection details come only from environment variables.

### 4. Connect Teams / WhatsApp alerts
In the dashboard, open **Connect Live Microsoft Teams / WhatsApp**:

- **Microsoft Teams:** create a channel Workflow from the template *"Post to a channel when a webhook request is received"*, copy the HTTP POST URL and paste it in. Classic Office 365 connector webhook URLs also work.
- **WhatsApp:** enter the Meta **WhatsApp Business Cloud API** Phone Number ID, access token and the recipient number (with country code).
- Click **Save & Send Live Test Alert** to confirm delivery.

Without channels configured, alerts are logged and previewed in the dashboard (Sandbox Mode), including a **Preview in WhatsApp** link.

## Dashboard & API

| Endpoint | Purpose |
| --- | --- |
| \`GET /\` | Dashboard |
| \`GET /iclock/cdata\` | ADMS device handshake |
| \`POST /iclock/cdata?table=ATTLOG\` | ADMS attendance push |
| \`GET /iclock/getrequest\` | ADMS device polling |
| \`GET /api/health\` | Health check |
| \`GET /api/state\` | Full state: roster, rules, logs, alerts, devices |
| \`GET /api/staff\` / \`POST /api/staff\` | Read / add or update an employee |
| \`DELETE /api/staff/:pin\` | Remove an employee |
| \`POST /api/staff/import-csv\` | Bulk CSV import (\`PIN,Name,Department,Role\`) |
| \`GET /api/staff/sample.csv\` | Download sample CSV |
| \`POST /api/staff/restore-sample\` | Restore the sample roster |
| \`POST /api/config/shift\` | Update shift start, grace, cutoff, organization name, alert recipient |
| \`POST /api/config/channels\` | Save Teams / WhatsApp settings, optional test alert |
| \`POST /api/simulate/punch\` | Simulate one device punch |
| \`POST /api/simulate/timeline\` | Run the full morning timeline |
| \`POST /api/simulate/absent-check\` | Run the absent roll-call |
| \`POST /api/reset\` | Clear today's logs and alerts (roster, rules and channels kept) |

## Demo data

The demo ships with generic sample employees (Kavitha R., Anitha S., Senthil K., Karthik M., Divya N.) in the **PulseAttend Demo Workspace**. Replace them with your own roster via the editor or CSV import, and set your organization name under **Shift & Alert Rules**.

## License

MIT
