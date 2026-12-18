<#
.SYNOPSIS
  PulseAttend — optional sync of attendance punches from the PulseAttend cloud dashboard
  into a local Microsoft SQL Server (or any SQL Server used by an existing ERP / HR database).

.DESCRIPTION
  Reads the attendance log from the PulseAttend REST API (/api/state), then upserts each
  punch into a local SQL Server table. Existing local systems (payroll, ERP, HR portals)
  can keep reading attendance from their own database — organizations keep full ownership
  of their data.

  All connection details come from environment variables or parameters. No secrets are
  stored in this script.

.ENVIRONMENT VARIABLES
  PULSEATTEND_URL     Base URL of the PulseAttend instance, e.g. https://<your-app>.azurewebsites.net
  PULSEATTEND_SQL     SQL Server connection string, e.g.
                      "Server=<sql-host>;Database=<database>;Integrated Security=True;TrustServerCertificate=True;"
                      or with SQL auth:
                      "Server=<sql-host>;Database=<database>;User Id=<sql-user>;Password=<from-secret-store>;TrustServerCertificate=True;"

.EXAMPLE
  $env:PULSEATTEND_URL = "https://<your-app>.azurewebsites.net"
  $env:PULSEATTEND_SQL = "Server=<sql-host>;Database=<database>;Integrated Security=True;TrustServerCertificate=True;"
  .\sync-sql.ps1

  # Run continuously every 5 minutes:
  .\sync-sql.ps1 -Loop -IntervalSeconds 300
#>
[CmdletBinding()]
param(
  [string]$PulseAttendUrl = $env:PULSEATTEND_URL,
  [string]$ConnectionString = $env:PULSEATTEND_SQL,
  [string]$Table = 'dbo.PulseAttendLog',
  [switch]$Loop,
  [int]$IntervalSeconds = 300
)

$ErrorActionPreference = 'Stop'

if (-not $PulseAttendUrl) { throw 'Set PULSEATTEND_URL (or pass -PulseAttendUrl).' }
if (-not $ConnectionString) { throw 'Set PULSEATTEND_SQL (or pass -ConnectionString).' }

# One-time table setup (safe to run repeatedly).
$ensureTable = @"
IF OBJECT_ID('$Table', 'U') IS NULL
BEGIN
  CREATE TABLE $Table (
    LogId        BIGINT        NOT NULL PRIMARY KEY,
    DeviceSerial NVARCHAR(64)  NULL,
    Pin          NVARCHAR(24)  NOT NULL,
    EmployeeName NVARCHAR(120) NULL,
    Department   NVARCHAR(80)  NULL,
    PunchDate    DATE          NOT NULL,
    PunchTime    TIME(0)       NOT NULL,
    Status       NVARCHAR(20)  NULL,
    LateByMin    INT           NULL,
    VerifyMode   NVARCHAR(30)  NULL,
    SyncedAtUtc  DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
  );
END
"@

$upsert = @"
MERGE $Table AS t
USING (SELECT @LogId AS LogId) AS s ON t.LogId = s.LogId
WHEN MATCHED THEN UPDATE SET
  DeviceSerial = @DeviceSerial, Pin = @Pin, EmployeeName = @EmployeeName, Department = @Department,
  PunchDate = @PunchDate, PunchTime = @PunchTime, Status = @Status, LateByMin = @LateByMin,
  VerifyMode = @VerifyMode, SyncedAtUtc = SYSUTCDATETIME()
WHEN NOT MATCHED THEN INSERT
  (LogId, DeviceSerial, Pin, EmployeeName, Department, PunchDate, PunchTime, Status, LateByMin, VerifyMode)
  VALUES (@LogId, @DeviceSerial, @Pin, @EmployeeName, @Department, @PunchDate, @PunchTime, @Status, @LateByMin, @VerifyMode);
"@

function Invoke-PulseAttendSync {
  $state = Invoke-RestMethod -Method Get -Uri ($PulseAttendUrl.TrimEnd('/') + '/api/state') -TimeoutSec 60
  $logs = @($state.logs)
  Write-Host ("Fetched {0} attendance records from {1}" -f $logs.Count, $PulseAttendUrl)

  $conn = New-Object System.Data.SqlClient.SqlConnection $ConnectionString
  $conn.Open()
  try {
    $cmd = $conn.CreateCommand(); $cmd.CommandText = $ensureTable; [void]$cmd.ExecuteNonQuery()
    $n = 0
    foreach ($l in $logs) {
      $cmd = $conn.CreateCommand(); $cmd.CommandText = $upsert
      [void]$cmd.Parameters.AddWithValue('@LogId', [int64]$l.id)
      [void]$cmd.Parameters.AddWithValue('@DeviceSerial', [string]$l.sn)
      [void]$cmd.Parameters.AddWithValue('@Pin', [string]$l.pin)
      [void]$cmd.Parameters.AddWithValue('@EmployeeName', [string]$l.name)
      [void]$cmd.Parameters.AddWithValue('@Department', [string]$l.dept)
      [void]$cmd.Parameters.AddWithValue('@PunchDate', [datetime]$l.date)
      [void]$cmd.Parameters.AddWithValue('@PunchTime', [timespan]$l.time)
      [void]$cmd.Parameters.AddWithValue('@Status', [string]$l.status)
      $late = if ($null -eq $l.lateBy) { [DBNull]::Value } else { [int]$l.lateBy }
      [void]$cmd.Parameters.AddWithValue('@LateByMin', $late)
      $verify = if ($l.verify) { [string]$l.verify } else { [DBNull]::Value }
      [void]$cmd.Parameters.AddWithValue('@VerifyMode', $verify)
      [void]$cmd.ExecuteNonQuery()
      $n++
    }
    Write-Host ("Synced {0} records into {1} at {2}" -f $n, $Table, (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
  }
  finally { $conn.Close() }
}

do {
  Invoke-PulseAttendSync
  if ($Loop) { Start-Sleep -Seconds $IntervalSeconds }
} while ($Loop)
