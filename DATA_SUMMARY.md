# Athena Data Check — MHTL Warehouse

Checked: **2026-07-07** (account `035058961135`, user `chayasin.agent.monitor`, region `ap-southeast-7`)

## Databases

| Database | Tables | Purpose |
|---|---|---|
| `mhtl-dwh` | 22 | Main warehouse: LOS + DMS tables, analytics views, data dictionary |
| `mhtl-metadata` | 1 | `data_description` — field-level dictionary (Thai) with source-system mapping |
| `mhtl-mls` | 10 | MLS system: AR/AP masters, payments, collateral, repossess, write-off |
| `default` | — | empty/system |

All Glue table definitions were last updated **2026-07-07 ~18:00** (pipeline ran today).

## Row counts & freshness

| Table | Rows | Date column | Min | Max |
|---|---:|---|---|---|
| `dms_contract` (live snapshot) | 49,626 | `asofdate` | 20260600 | 20260600 |
| `dms_contract_history` | 570,004 | `asofdate` (partition) | 20220600¹ | 20260500 |
| `dms_contact_note` | 5,237,841 | `notedate` | 2022-02-01 | **2026-07-06** |
| `dms_contact_legal` | 29,770 | `notedate` | 2022-02-02 | **2026-07-06** |
| `dms_customer` | 87,049 | — | | |
| `los_loan_app` | 36,201 | `createdate` | 2020-09-22 | **2026-07-06** |
| `los_loan_app_status` | 698,150 | `updatedt` | 2020-09-22 | **2026-07-06** |
| `los_customer` | 86,816 | — | | |
| `los_cib` | 6,334 | `searchdate` | 2022-05-11 | 2026-07-01 |

¹ Plus one malformed partition `2025200` — see issues below.

Activity tables (contact notes, loan apps, statuses) are fresh through **yesterday (2026-07-06)** — the feed is live.

## `dms_contract_history` partitions

Monthly snapshots `20241200` → `20260500`, continuous except as noted. Row counts grow
steadily ~25k → ~29k, then jump to **~49k from `20260200` (Feb 2026)** onward — scope of
the snapshot roughly doubled at that point (matches live `dms_contract` at 49,626).

## Data quality — `dms_contract` (live)

- 49,626 rows, `contractid` is **unique** (no duplicates)
- `checkercode`: 166 distinct officers; **2,117 rows (4.3%) have null/empty checkercode** (unassigned — relevant to per-officer scorecards)
- `dpdcode` range **−8 to 43**; 1,298 contracts (2.6%) at `dpdcode >= 4` (NPL per `NPL_DPD_MIN=4`)
- `ondueamt` nulls: only 2 rows
- Completeness guard: live 49,626 vs prior history (20260500) 49,455 = **1.003 ≥ 0.80** → run would proceed

## LOS sanity

`los_loan_app.result` distribution: Approve 24,915 · Cancel 5,940 · Reject 5,284 · Pending 41 · Search 15 · PreApprove 3 · null 3.
`los_loan_app_status` links via `seq` (~19 status events per app on average).

## Metadata

`mhtl-metadata.data_description` (59 rows) and `mhtl-dwh.data_dictionary` (59 rows) hold the
same dictionary: Thai business name → source system (DMS/LOS) → source field →
`mhtl-dwh` physical column → description. Example: `dpdcode` = monthly-cut delinquency
count, `totaldpd` = daily-cut DPD, `billcode` = collection officer (พนักงานตามหนี้).
`data_description` adds `resolve_status` (all sampled rows `ok`). At least one row in each
has column values shifted (missing `information` value) — cosmetic, worth a cleanup.

## Issues found

1. **Malformed history partition `2025200`** (7 digits, 15,235 rows). Jan 2025 (`20250100`)
   is missing from the sequence, and this partition's row count (~15k) is well below its
   neighbors (~25k) — likely a botched and/or partial January 2025 load. Should be renamed
   to `20250100` and backfilled, or dropped.
2. **History gap**: nothing between `20220600` (1,639 rows — a stray early partition) and
   `20241200`.
3. **Live snapshot label is June (`20260600`) while today is 2026-07-07** — either the
   July rollover hasn't happened yet or `asofdate` marks the open due-cycle month; also
   note `20260600` has not yet been archived into `dms_contract_history` (max `20260500`).
4. **4.3% of live contracts have no `checkercode`** — these fall out of per-officer
   metrics; consider a catch-all bucket (`MIN_PORTFOLIO_CONTRACTS` filter won't hide them).
5. **Feb 2026 scope jump** (~29k → ~49k contracts): month-over-month comparisons that
   cross `20260100`→`20260200` will be distorted; treat as a series break.
