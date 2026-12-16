import sql, { ConnectionPool } from "mssql";
import { randomUUID } from "crypto";
import { AppConfig, SqlServerConfig } from "./config";

const pools = new Map<string, ConnectionPool>();

/** "POS1\SQLEXPRESS" -> { server: "POS1", instanceName: "SQLEXPRESS" } */
function parseServer(serverStr: string): { server: string; instanceName?: string } {
  const [server, instanceName] = serverStr.split("\\");
  return instanceName ? { server, instanceName } : { server };
}

function buildMssqlConfig(sc: SqlServerConfig, requestTimeout = 30000): sql.config {
  const { server, instanceName } = parseServer(sc.server);
  return {
    server,
    database: sc.database,
    user: sc.username,
    password: sc.password,
    options: {
      trustServerCertificate: true,
      encrypt: false,
      ...(instanceName ? { instanceName } : {}),
    },
    connectionTimeout: 8000,
    requestTimeout,
  };
}

async function getPoolFor(sc: SqlServerConfig, requestTimeout = 30000): Promise<ConnectionPool> {
  const key = JSON.stringify({ ...sc, requestTimeout });
  const existing = pools.get(key);
  if (existing?.connected) {
    try {
      await existing.request().query("SELECT 1 AS ok");
      return existing;
    } catch {
      try {
        await existing.close();
      } catch {
        /* ignore */
      }
    }
  }
  const pool = new sql.ConnectionPool(buildMssqlConfig(sc, requestTimeout));
  pools.set(key, pool);
  await pool.connect();
  return pool;
}

async function getLocalPool(cfg: AppConfig): Promise<ConnectionPool> {
  return getPoolFor(cfg.sqlserver);
}

export async function getPool(cfg: AppConfig): Promise<ConnectionPool> {
  const active = cfg.active_connection === "central"
    ? cfg.dataSync.sqlserver
    : cfg.sqlserver;
  return getPoolFor(active);
}

/** Report aggregates over wide date ranges legitimately take longer than the
 * default 30s request timeout, and node-mssql only supports pool-level
 * requestTimeout (no per-request override) — so reports run on a separate
 * pool with a 5-minute timeout while operational queries keep failing fast. */
const REPORT_TIMEOUT_MS = 300000;

async function getReportPool(cfg: AppConfig): Promise<ConnectionPool> {
  const active = cfg.active_connection === "central"
    ? cfg.dataSync.sqlserver
    : cfg.sqlserver;
  return getPoolFor(active, REPORT_TIMEOUT_MS);
}

async function verifyPayloadSyncSchema(p: ConnectionPool, source: boolean): Promise<void> {
  const result = await p.request().query(`
    SELECT OBJECT_ID('dbo.dts_pitx_payload', 'U') AS tableId,
           COL_LENGTH('dbo.dts_pitx_payload', 'sync_id') AS syncIdLength,
           COL_LENGTH('dbo.dts_pitx_payload', 'sync_synced_at') AS syncTimestampLength
  `);
  const schema = result.recordset[0];
  if (!schema?.tableId) {
    throw new Error("dbo.dts_pitx_payload does not exist in the configured database.");
  }
  if (schema.syncIdLength === null || (source && schema.syncTimestampLength === null)) {
    throw new Error(
      source
        ? "Sync schema is missing on CheckPostingDB. Add sync_id and sync_synced_at using the provided SQL migration."
        : "Central sync schema is missing. Add sync_id using the provided SQL migration."
    );
  }
}

const PAYLOAD_SYNC_COLUMNS = [
  "businessdate", "transdatetime", "locationname", "storenum", "GUESTCHECKID",
  "ordertypename", "receipt_no", "netsales", "vat_12", "lessvat", "lessPWD",
  "lessSC", "lessEMP", "lessNtnlAth", "lessSoloparent", "voidtotal_amt",
  "voidtotal_qty", "gc_sales", "gc_excess", "otherdiscount", "vat", "gross_sales",
  "vatable_sales", "sc_vat_excempt_sales", "other_tax", "status", "retry_count",
  "next_retry_at", "transaction_id", "uuid", "submission_uuid", "submission_timestamp",
  "submission_checksum", "transaction_checksum", "last_error", "last_payload_sent",
  "last_response_body", "last_response_code", "last_attempt_at", "updated_at",
] as const;

const PAYLOAD_SYNC_FIELDS = ["sync_id", ...PAYLOAD_SYNC_COLUMNS] as const;

export async function testDataSyncConnection(cfg: AppConfig): Promise<{ dbName: string; tableExists: boolean; syncSchemaReady: boolean }> {
  const target = cfg.dataSync.sqlserver;
  if (!target.server || !target.database || !target.username || !target.password) {
    throw new Error("Enter the central SQL Server, database, username, and password in Settings.");
  }

  const central = new sql.ConnectionPool(buildMssqlConfig(target));
  try {
    await central.connect();
    const result = await central.request().query(`
      SELECT DB_NAME() AS dbName,
             OBJECT_ID('dbo.dts_pitx_payload', 'U') AS tableId,
             COL_LENGTH('dbo.dts_pitx_payload', 'sync_id') AS syncIdLength
    `);
    return {
      dbName: String(result.recordset[0].dbName),
      tableExists: Boolean(result.recordset[0].tableId),
      syncSchemaReady: result.recordset[0].syncIdLength !== null,
    };
  } finally {
    if (central.connected) await central.close();
  }
}

export async function syncPayloadToCentral(cfg: AppConfig): Promise<{ synced: number }> {
  const target = cfg.dataSync.sqlserver;
  if (!target.server || !target.database || !target.username || !target.password) {
    throw new Error("Enter the central SQL Server, database, username, and password in Settings.");
  }

  const source = await getLocalPool(cfg);
  await verifyPayloadSyncSchema(source, true);

  const central = new sql.ConnectionPool(buildMssqlConfig(target));
  let synced = 0;
  try {
    await central.connect();
    await verifyPayloadSyncSchema(central, false);

    const rowsResult = await source.request()
      .input("limit", sql.Int, Math.max(1, cfg.worker.batch_size || 100))
      .query(`
        SELECT TOP (@limit) sync_id, ${PAYLOAD_SYNC_COLUMNS.map((column) => `[${column}]`).join(", ")},
               CONVERT(VARCHAR(33), updated_at, 126) AS sync_source_updated_at
        FROM dbo.dts_pitx_payload
        WHERE sync_synced_at IS NULL OR updated_at > sync_synced_at
        ORDER BY updated_at, sync_id
      `);
    const rows = rowsResult.recordset as Array<Record<string, any>>;
    if (!rows.length) return { synced: 0 };

    const aliases = PAYLOAD_SYNC_FIELDS.map((column, index) => `@p${index} AS [${column}]`).join(", ");
    const insertColumns = PAYLOAD_SYNC_FIELDS.map((column) => `[${column}]`).join(", ");
    const insertValues = PAYLOAD_SYNC_FIELDS.map((column) => `source.[${column}]`).join(", ");
    const updates = PAYLOAD_SYNC_COLUMNS
      .map((column) => `target.[${column}] = source.[${column}]`)
      .join(", ");
    const mergeQuery = `
      MERGE dbo.dts_pitx_payload WITH (HOLDLOCK) AS target
      USING (SELECT ${aliases}) AS source
        ON target.sync_id = source.sync_id
      WHEN MATCHED THEN UPDATE SET ${updates}
      WHEN NOT MATCHED THEN
        INSERT (${insertColumns}) VALUES (${insertValues});
    `;

    for (const row of rows) {
      if (row.updated_at == null || !row.sync_source_updated_at) {
        throw new Error(`Payload ${row.sync_id} has no updated_at timestamp; it was not synced.`);
      }
      const request = central.request();
      PAYLOAD_SYNC_FIELDS.forEach((column, index) => {
        if (column === "sync_id") {
          request.input(`p${index}`, sql.UniqueIdentifier, row[column]);
        } else {
          request.input(`p${index}`, row[column] ?? null);
        }
      });
      await request.query(mergeQuery);

      await source.request()
        .input("syncId", sql.UniqueIdentifier, row.sync_id)
        .input("sourceUpdatedAt", sql.VarChar(33), row.sync_source_updated_at)
        .query(`
          UPDATE dbo.dts_pitx_payload
          SET sync_synced_at = updated_at
          WHERE sync_id = @syncId
            AND updated_at = CONVERT(DATETIME2(7), @sourceUpdatedAt, 126)
        `);
      synced++;
    }

    return { synced };
  } finally {
    if (central.connected) await central.close();
  }
}

export async function testConnection(cfg: AppConfig): Promise<{
  ok: boolean;
  message: string;
  version?: string;
  dbName?: string;
  tables?: { name: string; exists: boolean; rows?: number }[];
}> {
  try {
    const p = await getLocalPool(cfg);
    const versionRes = await p.request().query("SELECT @@VERSION AS v");
    const version = String(versionRes.recordset[0].v).split("\n")[0];

    const dbRes = await p.request().query("SELECT DB_NAME() AS n");
    const dbName = dbRes.recordset[0].n as string;

    const tables = [];
    for (const table of ["v_salesdetails", "dts_pitx_payload"]) {
      const existsRes = await p
        .request()
        .input("t", sql.VarChar, table)
        .query(
          "SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = @t"
        );
      const exists = existsRes.recordset[0].c > 0;
      let rows: number | undefined;
      if (exists) {
        const countRes = await p.request().query(`SELECT COUNT(*) AS c FROM dbo.${table}`);
        rows = countRes.recordset[0].c;
      }
      tables.push({ name: table, exists, rows });
    }

    return { ok: true, message: "Connected successfully", version, dbName, tables };
  } catch (e: any) {
    return { ok: false, message: e?.message ?? String(e) };
  }
}

const REQUIRED_COLUMNS: Record<string, string> = {
  locationname: "VARCHAR(255) NULL",
  storenum: "INT NULL",
  ordertypename: "VARCHAR(255) NULL",
  otherdiscount: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  receipt_no: "VARCHAR(155) NULL",
  vat: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  vatable_sales: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  sc_vat_excempt_sales: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  other_tax: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  gross_sales: "DECIMAL(18, 2) NOT NULL DEFAULT 0",
  // columns needed by the submission logic ported from tsms_common.py --
  // transaction_id/uuid identify the row on TSMS; submission_checksum /
  // transaction_checksum are only ever written once TSMS has actually
  // accepted the transaction; next_retry_at implements the 429/5xx backoff
  // windows; the last_* columns log every attempt (success or failure) for
  // the "view details" panel.
  transaction_id: "VARCHAR(155) NULL",
  uuid: "VARCHAR(155) NULL",
  submission_uuid: "VARCHAR(155) NULL",
  submission_timestamp: "DATETIME2 NULL",
  submission_checksum: "VARCHAR(64) NULL",
  transaction_checksum: "VARCHAR(64) NULL",
  retry_count: "INT NOT NULL DEFAULT 0",
  next_retry_at: "DATETIME2 NULL",
  last_error: "VARCHAR(2000) NULL",
  last_payload_sent: "NVARCHAR(MAX) NULL",
  last_response_body: "NVARCHAR(MAX) NULL",
  last_response_code: "INT NULL",
  last_attempt_at: "DATETIME2 NULL",
};

async function ensureColumnsExist(p: ConnectionPool): Promise<void> {
  for (const [col, colType] of Object.entries(REQUIRED_COLUMNS)) {
    try {
      const existsRes = await p
        .request()
        .input("c", sql.VarChar, col)
        .query(
          "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'dts_pitx_payload' AND COLUMN_NAME = @c"
        );
      if (existsRes.recordset.length === 0) {
        await p.request().query(`ALTER TABLE dbo.dts_pitx_payload ADD [${col}] ${colType}`);
      }
    } catch {
      /* mirrors the Python app: best-effort, ignore per-column failures */
    }
  }
}

/**
 * Aggregates dbo.v_salesdetails into dbo.dts_pitx_payload for [startDate, endDate],
 * handling voided FCRInvNumbers (negative "Item Sale" rows) as their own void records.
 * 
 * UPSERT logic: If receipt_no exists and is_void = 1, UPDATE voidtotal_amt/voidtotal_qty.
 * If receipt_no doesn't exist, INSERT new record.
 * 
 * All values are used directly from v_salesdetails source (NO CALCULATIONS):
 * - netsales = v.Netsales
 * - vat_12 = v.taxcollected
 * - lessvat = SUM(v.lessvat)
 * - lessPWD = SUM(v.LessPWD)
 * - lessSC = SUM(v.LessSC)
 * - lessEMP = SUM(v.lessemp)
 * - lessNtnlAth = SUM(v.lessNationalAth)
 * - lessSoloparent = SUM(v.lessSoloparent)
 * - vatable_sales = v.VatableSales (if lessvat=0) else 0
 * - sc_vat_excempt_sales = v.Netsales (if lessvat>0) else 0
 * - vat = v.taxcollected
 * - gross_sales = netsales + vat_12 + lessPWD + lessSC + lessSoloparent + lessNtnlAth + lessEMP
 */
export async function transfer(
  cfg: AppConfig,
  startDate: string,
  endDate: string
): Promise<number> {
  const p = await getLocalPool(cfg);
  await ensureColumnsExist(p);

  const { locationname, storenum } = cfg.filters;

  const query = `
    DECLARE @startDate DATE = @p_startDate;
    DECLARE @endDate DATE = @p_endDate;
    DECLARE @mergeActions TABLE (ActionName NVARCHAR(10));
    SET NOCOUNT ON;

    WITH VoidFCR AS (
        SELECT DISTINCT voidLine.BusinessDate, voidLine.FCRInvNumber
        FROM dbo.v_salesdetails voidLine
        WHERE voidLine.BusinessDate BETWEEN @startDate AND @endDate
          AND voidLine.Transtype = 'Item Sale'
          AND voidLine.amt < 0
          AND voidLine.FCRInvNumber IS NOT NULL
          AND voidLine.FCRInvNumber <> ''
          -- A negative check is a full void when it has no positive item
          -- sales on that same check. The original sale can share its FCR
          -- invoice number while using a different CheckNumber.
          AND NOT EXISTS (
              SELECT 1
              FROM dbo.v_salesdetails positiveLine
              WHERE positiveLine.BusinessDate = voidLine.BusinessDate
                AND positiveLine.FCRInvNumber = voidLine.FCRInvNumber
                AND positiveLine.CheckNumber = voidLine.CheckNumber
                AND positiveLine.Transtype = 'Item Sale'
                AND positiveLine.amt > 0
          )
    ),
    -- A void may contain only the trailing digits of the original FCR
    -- invoice (for example 3277 for 123277). Resolve it to a same-day
    -- positive sale, preferring the closest longer FCR match.
    VoidPartnerCandidates AS (
        SELECT
            vf.BusinessDate,
            vf.FCRInvNumber AS VoidFCRInvNumber,
            pos.FCRInvNumber AS PartnerFCRInvNumber,
            ROW_NUMBER() OVER (
                PARTITION BY vf.BusinessDate, vf.FCRInvNumber
                ORDER BY
                    LEN(CONVERT(VARCHAR(155), pos.FCRInvNumber)) - LEN(CONVERT(VARCHAR(155), vf.FCRInvNumber)) ASC,
                    ABS(DATEDIFF(SECOND, MIN(vfrow.sys_datetime), MAX(pos.sys_datetime))) ASC,
                    MAX(pos.CheckNumber) DESC
            ) AS PartnerRank
        FROM VoidFCR vf
        INNER JOIN dbo.v_salesdetails vfrow
            ON vfrow.FCRInvNumber = vf.FCRInvNumber
           AND vfrow.BusinessDate = vf.BusinessDate
           AND vfrow.BusinessDate BETWEEN @startDate AND @endDate
           AND vfrow.Transtype = 'Item Sale'
           AND vfrow.amt < 0
        INNER JOIN dbo.v_salesdetails pos
            ON pos.BusinessDate = vfrow.BusinessDate
           AND pos.Transtype = 'Item Sale'
           AND pos.amt > 0
           AND pos.CheckNumber <> vfrow.CheckNumber
           AND pos.FCRInvNumber IS NOT NULL
           AND CONVERT(VARCHAR(155), pos.FCRInvNumber) LIKE '%' + CONVERT(VARCHAR(155), vf.FCRInvNumber)
           AND LEN(CONVERT(VARCHAR(155), pos.FCRInvNumber)) > LEN(CONVERT(VARCHAR(155), vf.FCRInvNumber))
        GROUP BY vf.BusinessDate, vf.FCRInvNumber, pos.FCRInvNumber
    ),
    VoidPartnerMap AS (
        SELECT BusinessDate, VoidFCRInvNumber, PartnerFCRInvNumber
        FROM VoidPartnerCandidates
        WHERE PartnerRank = 1
    ),
    -- Identify Solo Parent transactions
    SoloParentDiscount AS (
        SELECT DISTINCT FCRInvNumber
        FROM dbo.v_salesdetails
        WHERE BusinessDate BETWEEN @startDate AND @endDate
          AND Transtype = 'Discount'
          AND Itemname LIKE 'Solo Parent%'
          AND FCRInvNumber IS NOT NULL
          AND FCRInvNumber <> ''
    ),
    VoidAgg AS (
        SELECT
            v.BusinessDate,
            MAX(v.sys_datetime) AS transdatetime,
            COALESCE(vpm.PartnerFCRInvNumber, v.FCRInvNumber) AS guestcheckid,
            -- ordertypename: 
            -- If Solo Parent -> 'Solo Parent'
            -- If Employee -> 'Employee'
            -- Otherwise use source
            CASE 
                WHEN sp.FCRInvNumber IS NOT NULL THEN 'Solo Parent'
                WHEN SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessemp ELSE 0 END), 0)) > 0 THEN 'Employee'
                ELSE MAX(v.order_type)
            END AS ordertypename,
            MAX(COALESCE(vpm.PartnerFCRInvNumber, v.FCRInvNumber)) AS receipt_no,
            -- netsales: from source
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.Netsales ELSE 0 END), 0)) AS netsales,
            -- vat_12: Use taxcollected from source for ALL transactions
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.taxcollected ELSE 0 END), 0)) AS vat_12,
            -- lessvat: SUM the lessvat column from v_salesdetails
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessvat ELSE 0 END), 0)) AS lessvat,
            -- Use source values directly for all discount columns (NO CALCULATIONS)
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.LessPWD ELSE 0 END), 0)) AS lessPWD,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.LessSC ELSE 0 END), 0)) AS lessSC,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessemp ELSE 0 END), 0)) AS lessEMP,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessNationalAth ELSE 0 END), 0)) AS lessNtnlAth,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessSoloparent ELSE 0 END), 0)) AS lessSoloparent,
            -- voidtotal_amt: Capture negative amounts
            SUM(ISNULL(ABS(CASE WHEN v.amt < 0 THEN v.amt ELSE 0 END), 0)) AS voidtotal_amt,
            -- voidtotal_qty: Capture negative quantities
            SUM(ISNULL(ABS(CASE WHEN v.amt < 0 THEN v.qty ELSE 0 END), 0)) AS voidtotal_qty,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.srvc_amt ELSE 0 END), 0)) AS gc_sales,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.GC_excess ELSE 0 END), 0)) AS gc_excess,
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.other_disc ELSE 0 END), 0)) AS otherdiscount,
            -- vat: Same as vat_12 (use taxcollected from source)
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.taxcollected ELSE 0 END), 0)) AS vat,
            -- gross_sales: netsales + vat_12 + lessPWD + lessSC + lessSoloparent + lessNtnlAth + lessEMP
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.Netsales ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.taxcollected ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.LessPWD ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.LessSC ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessSoloparent ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessNationalAth ELSE 0 END), 0)) +
            SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessemp ELSE 0 END), 0)) AS gross_sales,
            -- vatable_sales: 
            -- If lessvat = 0 (VATable): use VatableSales from source
            -- If lessvat > 0 (VAT-exempt): 0
            CASE
                WHEN SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessvat ELSE 0 END), 0)) = 0
                THEN SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.VatableSales ELSE 0 END), 0))
                ELSE 0
            END AS vatable_sales,
            -- sc_vat_excempt_sales: 
            -- If lessvat > 0 (VAT-exempt): use Netsales from source
            -- If lessvat = 0 (VATable): 0
            CASE
                WHEN SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.lessvat ELSE 0 END), 0)) > 0
                THEN SUM(ISNULL(ABS(CASE WHEN v.amt > 0 THEN v.Netsales ELSE 0 END), 0))
                ELSE 0
            END AS sc_vat_excempt_sales,
            0 AS other_tax,
            -- Flag to identify if this is a void transaction (has negative values)
            CASE 
                WHEN SUM(ISNULL(ABS(CASE WHEN v.amt < 0 THEN v.amt ELSE 0 END), 0)) > 0 
                     OR SUM(ISNULL(ABS(CASE WHEN v.amt < 0 THEN v.qty ELSE 0 END), 0)) > 0
                THEN 1 
                ELSE 0 
            END AS is_void
        FROM dbo.v_salesdetails v
        INNER JOIN VoidFCR vf ON v.FCRInvNumber = vf.FCRInvNumber AND v.BusinessDate = vf.BusinessDate
        LEFT JOIN VoidPartnerMap vpm ON vpm.VoidFCRInvNumber = v.FCRInvNumber AND vpm.BusinessDate = v.BusinessDate
        LEFT JOIN SoloParentDiscount sp ON v.FCRInvNumber = sp.FCRInvNumber
        WHERE v.Transtype = 'Item Sale'
          AND v.BusinessDate BETWEEN @startDate AND @endDate
        GROUP BY v.BusinessDate, v.FCRInvNumber, vpm.PartnerFCRInvNumber, sp.FCRInvNumber
    ),
    NormalAgg AS (
        SELECT
            v.BusinessDate,
            MAX(v.sys_datetime) AS transdatetime,
            MAX(v.FCRInvNumber) AS guestcheckid,
            -- ordertypename: 
            -- If Solo Parent -> 'Solo Parent'
            -- If Employee -> 'Employee'
            -- Otherwise use source
            CASE 
                WHEN sp.FCRInvNumber IS NOT NULL THEN 'Solo Parent'
                WHEN SUM(ISNULL(v.lessemp, 0)) > 0 THEN 'Employee'
                ELSE MAX(v.order_type)
            END AS ordertypename,
            MAX(v.FCRInvNumber) AS receipt_no,
            -- Keep source signs so cancelled item lines offset their sale lines.
            SUM(ISNULL(v.Netsales, 0)) AS netsales,
            -- vat_12: Use taxcollected from source for ALL transactions
            SUM(ISNULL(v.taxcollected, 0)) AS vat_12,
            -- lessvat: SUM the lessvat column from v_salesdetails
            SUM(ISNULL(v.lessvat, 0)) AS lessvat,
            -- Use source values directly for all discount columns (NO CALCULATIONS)
            SUM(ISNULL(v.LessPWD, 0)) AS lessPWD,
            SUM(ISNULL(v.LessSC, 0)) AS lessSC,
            SUM(ISNULL(v.lessemp, 0)) AS lessEMP,
            SUM(ISNULL(v.lessNationalAth, 0)) AS lessNtnlAth,
            SUM(ISNULL(v.lessSoloparent, 0)) AS lessSoloparent,
            -- voidtotal_amt: 0 for non-void transactions
            0 AS voidtotal_amt,
            -- voidtotal_qty: 0 for non-void transactions
            0 AS voidtotal_qty,
            SUM(ISNULL(v.srvc_amt, 0)) AS gc_sales,
            SUM(ISNULL(v.GC_excess, 0)) AS gc_excess,
            SUM(ISNULL(v.other_disc, 0)) AS otherdiscount,
            -- vat: Same as vat_12 (use taxcollected from source)
            SUM(ISNULL(v.taxcollected, 0)) AS vat,
            -- gross_sales: netsales + vat_12 + lessPWD + lessSC + lessSoloparent + lessNtnlAth + lessEMP
            SUM(ISNULL(v.Netsales, 0)) +
            SUM(ISNULL(v.taxcollected, 0)) +
            SUM(ISNULL(v.LessPWD, 0)) +
            SUM(ISNULL(v.LessSC, 0)) +
            SUM(ISNULL(v.lessSoloparent, 0)) +
            SUM(ISNULL(v.lessNationalAth, 0)) +
            SUM(ISNULL(v.lessemp, 0)) AS gross_sales,
            -- vatable_sales: 
            -- If lessvat = 0 (VATable): use VatableSales from source
            -- If lessvat > 0 (VAT-exempt): 0
            CASE
                WHEN SUM(ISNULL(v.lessvat, 0)) = 0
                THEN SUM(ISNULL(v.VatableSales, 0))
                ELSE 0
            END AS vatable_sales,
            -- sc_vat_excempt_sales: 
            -- If lessvat > 0 (VAT-exempt): use Netsales from source
            -- If lessvat = 0 (VATable): 0
            CASE
                WHEN SUM(ISNULL(v.lessvat, 0)) > 0
                THEN SUM(ISNULL(v.Netsales, 0))
                ELSE 0
            END AS sc_vat_excempt_sales,
            0 AS other_tax,
            0 AS is_void
        FROM dbo.v_salesdetails v
        LEFT JOIN VoidFCR vf ON v.FCRInvNumber = vf.FCRInvNumber AND v.BusinessDate = vf.BusinessDate
        LEFT JOIN SoloParentDiscount sp ON v.FCRInvNumber = sp.FCRInvNumber
        WHERE vf.FCRInvNumber IS NULL
          AND v.Transtype = 'Item Sale'
          AND v.amt <> 0
          AND v.BusinessDate BETWEEN @startDate AND @endDate
        GROUP BY v.BusinessDate, v.CheckNumber, sp.FCRInvNumber
    ),
    CombinedData AS (
        SELECT * FROM VoidAgg
        UNION ALL
        SELECT * FROM NormalAgg
    ),
    DeduplicatedData AS (
        SELECT
            BusinessDate, transdatetime, guestcheckid, ordertypename, receipt_no,
            netsales, vat_12, lessvat, lessPWD, lessSC, lessEMP, lessNtnlAth, lessSoloparent,
            voidtotal_amt, voidtotal_qty, gc_sales, gc_excess, otherdiscount,
            vat, gross_sales, vatable_sales, sc_vat_excempt_sales, other_tax,
            is_void,
            ROW_NUMBER() OVER (PARTITION BY receipt_no ORDER BY transdatetime DESC) AS rn
        FROM CombinedData
        WHERE receipt_no IS NOT NULL AND receipt_no <> ''
    )
    -- UPSERT: INSERT if not exists, UPDATE if exists with void values
    MERGE INTO dbo.dts_pitx_payload AS target
    USING (
        SELECT
            BusinessDate, transdatetime, @p_locationname AS locationname, @p_storenum AS storenum,
            guestcheckid AS GUESTCHECKID, ordertypename, receipt_no,
            netsales, vat_12, lessvat, lessPWD, lessSC, lessEMP,
            lessNtnlAth, lessSoloparent, voidtotal_amt, voidtotal_qty,
            gc_sales, gc_excess, otherdiscount,
            vat, gross_sales, vatable_sales, sc_vat_excempt_sales, other_tax,
            is_void,
            'pending' AS status,
            SYSDATETIME() AS updated_at
        FROM DeduplicatedData
        WHERE rn = 1
    ) AS source
    ON target.receipt_no = source.receipt_no
    WHEN MATCHED AND source.is_void = 1 THEN
        -- UPDATE only the void-related columns when a void transaction is detected
        UPDATE SET
            target.voidtotal_amt = source.voidtotal_amt,
            target.voidtotal_qty = source.voidtotal_qty,
            target.updated_at = SYSDATETIME()
    WHEN NOT MATCHED THEN
        -- INSERT new record
        INSERT (
            businessdate, transdatetime, locationname, storenum,
            GUESTCHECKID, ordertypename, receipt_no,
            netsales, vat_12, lessvat, lessPWD, lessSC, lessEMP,
            lessNtnlAth, lessSoloparent, voidtotal_amt, voidtotal_qty,
            gc_sales, gc_excess, otherdiscount,
            vat, gross_sales, vatable_sales, sc_vat_excempt_sales, other_tax,
            status, updated_at
        )
        VALUES (
            source.BusinessDate, source.transdatetime, source.locationname, source.storenum,
            source.GUESTCHECKID, source.ordertypename, source.receipt_no,
            source.netsales, source.vat_12, source.lessvat, source.lessPWD, source.lessSC, source.lessEMP,
            source.lessNtnlAth, source.lessSoloparent, source.voidtotal_amt, source.voidtotal_qty,
            source.gc_sales, source.gc_excess, source.otherdiscount,
            source.vat, source.gross_sales, source.vatable_sales, source.sc_vat_excempt_sales, source.other_tax,
            source.status, source.updated_at
        )
      OUTPUT $action INTO @mergeActions;

    SELECT COUNT(*) AS InsertedCount
    FROM @mergeActions
    WHERE ActionName = 'INSERT';
  `;

  const result = await p
    .request()
    .input("p_startDate", sql.Date, startDate)
    .input("p_endDate", sql.Date, endDate)
    .input("p_locationname", sql.VarChar, locationname)
    .input("p_storenum", sql.Int, storenum)
    .query(query);

  const inserted = result.recordset?.[0]?.InsertedCount ?? result.rowsAffected.at(-1) ?? 0;
  return Math.max(0, inserted);
}

export interface RecordFilters {
  guestCheckId?: string;
  date?: string; // YYYY-MM-DD
  status?: "" | "pending" | "submitted" | "failed" | "voided";
}

export async function getStatusCounts(
  cfg: AppConfig,
  filters: RecordFilters = {}
): Promise<Record<string, number>> {
  const p = await getPool(cfg);
  const req = p.request();
  const where = buildWhereClause(req, filters);
  const res = await req.query(`
    SELECT status, COUNT(*) AS c
    FROM dbo.dts_pitx_payload
    ${where}
    GROUP BY status
  `);
  const counts: Record<string, number> = { total: 0, pending: 0, submitted: 0, failed: 0, voided: 0 };
  for (const row of res.recordset) {
    const key = String(row.status ?? "").toLowerCase();
    if (key in counts) counts[key] = row.c;
    counts.total += row.c;
  }
  return counts;
}

export async function getSummaryMetrics(
  cfg: AppConfig,
  filters: RecordFilters
): Promise<Record<string, number>> {
  const p = await getPool(cfg);
  const req = p.request();
  const where = buildWhereClause(req, filters);
  const res = await req.query(`
    SELECT
      ISNULL(SUM(netsales), 0) AS netsales,
      ISNULL(SUM(vat_12), 0) AS vat_12,
      ISNULL(SUM(lessvat), 0) AS lessvat,
      ISNULL(SUM(lessSC), 0) AS lessSC,
      ISNULL(SUM(lessPWD), 0) AS lessPWD,
      ISNULL(SUM(lessNtnlAth), 0) AS lessNtnlAth,
      ISNULL(SUM(lessSoloparent), 0) AS lessSoloParent,
      ISNULL(SUM(lessEMP), 0) AS lessEMP,
      ISNULL(SUM(gc_excess), 0) AS gc_excess,
      ISNULL(SUM(netsales) + SUM(vat_12), 0) AS total_revenue
    FROM dbo.dts_pitx_payload
    ${where}
    ${where ? "AND " : "WHERE "}LOWER(status) <> 'voided'
  `);
  const voidReq = p.request();
  const voidWhere = buildWhereClause(voidReq, filters);
  const voidRes = await voidReq.query(`SELECT ISNULL(SUM(voidtotal_amt), 0) AS void_amt FROM dbo.dts_pitx_payload ${voidWhere}`);
  return { ...res.recordset[0], void_amt: voidRes.recordset[0].void_amt };
}

function buildWhereClause(req: sql.Request, filters: RecordFilters): string {
  const clauses: string[] = [];
  if (filters.guestCheckId) {
    req.input("guestCheckId", sql.VarChar, `%${filters.guestCheckId}%`);
    clauses.push("GUESTCHECKID LIKE @guestCheckId");
  }
  if (filters.date) {
    req.input("date", sql.Date, filters.date);
    clauses.push("businessdate = @date");
  }
  if (filters.status) {
    req.input("status", sql.VarChar, filters.status);
    clauses.push("LOWER(status) = LOWER(@status)");
  }
  return clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
}

export async function fetchRecords(
  cfg: AppConfig,
  filters: RecordFilters,
  page: number,
  pageSize: number
): Promise<{ rows: any[]; total: number }> {
  const p = await getPool(cfg);

  const countReq = p.request();
  const countWhere = buildWhereClause(countReq, filters);
  const countRes = await countReq.query(
    `SELECT COUNT(*) AS c FROM dbo.dts_pitx_payload ${countWhere}`
  );
  const total = countRes.recordset[0].c as number;

  const req = p.request();
  const where = buildWhereClause(req, filters);
  req.input("offset", sql.Int, Math.max(0, (page - 1) * pageSize));
  req.input("pageSize", sql.Int, pageSize);
  const res = await req.query(`
    SELECT * FROM dbo.dts_pitx_payload
    ${where}
    ORDER BY businessdate DESC, transdatetime DESC
    OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
  `);

  return { rows: res.recordset, total };
}

export async function fetchAllRecords(
  cfg: AppConfig,
  filters: RecordFilters
): Promise<any[]> {
  const p = await getPool(cfg);
  const req = p.request();
  const where = buildWhereClause(req, filters);
  const res = await req.query(`
    SELECT * FROM dbo.dts_pitx_payload
    ${where}
    ORDER BY businessdate DESC, transdatetime DESC
  `);
  return res.recordset;
}

/**
 * Rows eligible for (re)submission in [startDate, endDate] -- 1:1 port of
 * tsms_common.py::fetch_pending_by_date()'s eligibility rule, extended
 * across a date range: never touches 'submitted'/'voided' rows, keeps
 * 'failed' rows eligible only while retry_count < max_retries, and honors
 * any backoff/rate-limit window set on next_retry_at.
 */
export async function fetchPendingByDate(
  cfg: AppConfig,
  startDate: string,
  endDate: string
): Promise<any[]> {
  const p = await getPool(cfg);
  const res = await p
    .request()
    .input("start", sql.Date, startDate)
    .input("end", sql.Date, endDate)
    .input("maxRetries", sql.Int, cfg.worker.max_retries)
    .query(`
      SELECT * FROM dbo.dts_pitx_payload
      WHERE businessdate BETWEEN @start AND @end
        AND LOWER(status) NOT IN ('submitted', 'voided')
        AND (LOWER(status) = 'pending' OR retry_count < @maxRetries)
        AND (next_retry_at IS NULL OR next_retry_at <= SYSDATETIME())
      ORDER BY businessdate ASC, transdatetime ASC
    `);
  return res.recordset;
}

/** Finds already-submitted transactions whose POS reversal was detected
 * during the automation transfer. */
export async function fetchSubmittedVoids(cfg: AppConfig): Promise<any[]> {
  const p = await getPool(cfg);
  const res = await p
    .request()
    .query(`
      SELECT * FROM dbo.dts_pitx_payload
      WHERE LOWER(status) = 'submitted'
        AND (ISNULL(voidtotal_amt, 0) > 0 OR ISNULL(voidtotal_qty, 0) > 0)
      ORDER BY businessdate ASC, transdatetime ASC
    `);
  return res.recordset;
}

export async function fetchRecordByGuestCheckId(cfg: AppConfig, guestCheckId: string) {
  const p = await getPool(cfg);
  const res = await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .query("SELECT TOP 1 * FROM dbo.dts_pitx_payload WHERE GUESTCHECKID = @id");
  return res.recordset[0] ?? null;
}

export async function resetForResubmit(cfg: AppConfig, guestCheckId: string): Promise<boolean> {
  const p = await getPool(cfg);
  // Mirrors tsms_common.py::reset_for_resubmit(): refuses to touch a row
  // that's already status='submitted', enforced here at the DB layer (not
  // just the UI), so an already-accepted transaction can never be resent.
  const res = await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .query(`
      UPDATE dbo.dts_pitx_payload
      SET status = 'pending', retry_count = 0, next_retry_at = NULL,
          last_error = NULL, updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id AND status <> 'submitted'
    `);
  return (res.rowsAffected[0] ?? 0) > 0;
}

/**
 * transaction_id must stay fixed across retries (Sec 13.4). Rows should
 * already have one from aggregation, so this is a safety net -- generated
 * once here and persisted immediately, before the first send attempt --
 * never regenerated afterwards (except the deliberate 409 case handled in
 * tsms.ts::submitOne via updateTransactionId). 1:1 port of
 * ensure_transaction_id().
 */
export async function ensureTransactionId(
  cfg: AppConfig,
  guestCheckId: string,
  existingTransactionId: string | null
): Promise<string> {
  if (existingTransactionId) return existingTransactionId;
  const p = await getPool(cfg);
  const newId = randomUUID();
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("txId", sql.VarChar, newId)
    .query(`
      UPDATE dbo.dts_pitx_payload
      SET transaction_id = @txId, updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id AND transaction_id IS NULL
    `);
  return newId;
}

/** Only used for the deliberate 409-conflict-on-a-pending-row case in
 * submitOne() -- persists the freshly generated transaction_id so the row
 * and every subsequent call (including a post-submit void) stay in sync. */
export async function updateTransactionId(cfg: AppConfig, guestCheckId: string, newTransactionId: string): Promise<void> {
  const p = await getPool(cfg);
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("txId", sql.VarChar, newTransactionId)
    .query(`UPDATE dbo.dts_pitx_payload SET transaction_id = @txId WHERE GUESTCHECKID = @id`);
}

/** Logs every attempt -- success or failure -- so a "view details" panel
 * can always show the full request payload and full API response,
 * regardless of outcome. 1:1 port of record_attempt(). */
export async function recordAttempt(
  cfg: AppConfig,
  guestCheckId: string,
  submission: Record<string, any>,
  responseData: any,
  httpCode: number | null
): Promise<void> {
  const p = await getPool(cfg);
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("payload", sql.NVarChar(sql.MAX), JSON.stringify(submission, null, 2))
    .input("response", sql.NVarChar(sql.MAX), responseData !== null && responseData !== undefined ? JSON.stringify(responseData, null, 2) : null)
    .input("code", sql.Int, httpCode)
    .query(`
      UPDATE dbo.dts_pitx_payload SET
        last_payload_sent = @payload,
        last_response_body = @response,
        last_response_code = @code,
        last_attempt_at = SYSDATETIME(),
        updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id
    `);
}

/** Only writes submission_uuid/checksums once TSMS has actually accepted
 * the transaction -- they stay blank until success. transaction_id was
 * already set earlier and is left untouched here. 1:1 port of
 * mark_submitted(). */
export async function markSubmitted(cfg: AppConfig, guestCheckId: string, submission: Record<string, any>): Promise<void> {
  const p = await getPool(cfg);
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("uuid", sql.VarChar, submission.submission_uuid)
    .input("subUuid", sql.VarChar, submission.submission_uuid)
    .input("subTimestamp", sql.DateTime2, submission.submission_timestamp ?? null)
    .input("subChecksum", sql.VarChar, submission.payload_checksum)
    .input("txnChecksum", sql.VarChar, submission.transaction?.payload_checksum ?? null)
    .query(`
      UPDATE dbo.dts_pitx_payload SET
        status = 'submitted',
        uuid = @uuid,
        submission_uuid = @subUuid,
        submission_timestamp = @subTimestamp,
        submission_checksum = @subChecksum,
        transaction_checksum = @txnChecksum,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id
    `);
}

/** Marks a row as voided after a successful void API call. 1:1 port of
 * mark_voided(). */
export async function markVoided(
  cfg: AppConfig,
  guestCheckId: string,
  voidPayload: { submission_uuid?: string; payload_checksum?: string; submission_timestamp?: string }
): Promise<void> {
  const p = await getPool(cfg);
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("uuid", sql.VarChar, voidPayload.submission_uuid ?? null)
    .input("subUuid", sql.VarChar, voidPayload.submission_uuid ?? null)
    .input("subTimestamp", sql.DateTime2, voidPayload.submission_timestamp ?? null)
    .input("checksum", sql.VarChar, voidPayload.payload_checksum ?? null)
    .query(`
      UPDATE dbo.dts_pitx_payload SET
        status = 'voided',
        uuid = @uuid,
        submission_uuid = @subUuid,
        submission_timestamp = @subTimestamp,
        submission_checksum = @checksum,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id
    `);
}

/** 429 responses don't count against retry_count -- just pause and try
 * again after the server-specified delay (Sec 13.2). 1:1 port of
 * mark_rate_limited(). */
export async function markRateLimited(cfg: AppConfig, guestCheckId: string, retryAfterSeconds: number, message: string): Promise<void> {
  const p = await getPool(cfg);
  await p
    .request()
    .input("id", sql.VarChar, guestCheckId)
    .input("err", sql.VarChar, message.slice(0, 500))
    .input("delaySeconds", sql.Int, Math.round(retryAfterSeconds))
    .query(`
      UPDATE dbo.dts_pitx_payload SET
        last_error = @err,
        next_retry_at = DATEADD(SECOND, @delaySeconds, SYSDATETIME()),
        updated_at = SYSDATETIME()
      WHERE GUESTCHECKID = @id
    `);
}

/**
 * Used for every failure type (retryable 5xx/network AND terminal
 * 401/403/409/422) so both behave the same way in fetchPendingByDate:
 * retry_count increments by 1 per attempt, and the row stays eligible for
 * resubmission until it's actually been tried maxRetries times -- not
 * instantly locked out after a single terminal error (a bad token is often
 * fixed outside the payload, e.g. updating it in Settings, so it's
 * reasonable to keep retrying those too; a 409 data conflict will just keep
 * failing harmlessly until someone investigates). backoffSeconds=0 means
 * "eligible again next cycle" (terminal errors); a positive value applies
 * exponential backoff (5xx/network errors, Sec 13.1). 1:1 port of
 * mark_failed().
 */
export async function markFailed(
  cfg: AppConfig,
  guestCheckId: string,
  message: string,
  currentRetryCount: number,
  maxRetries: number,
  backoffSeconds = 0
): Promise<boolean> {
  const p = await getPool(cfg);
  const newCount = currentRetryCount + 1;
  if (backoffSeconds) {
    await p
      .request()
      .input("id", sql.VarChar, guestCheckId)
      .input("count", sql.Int, newCount)
      .input("err", sql.VarChar, message.slice(0, 500))
      .input("delaySeconds", sql.Int, backoffSeconds)
      .query(`
        UPDATE dbo.dts_pitx_payload SET
          status = 'failed', retry_count = @count, last_error = @err,
          next_retry_at = DATEADD(SECOND, @delaySeconds, SYSDATETIME()),
          updated_at = SYSDATETIME()
        WHERE GUESTCHECKID = @id
      `);
  } else {
    await p
      .request()
      .input("id", sql.VarChar, guestCheckId)
      .input("count", sql.Int, newCount)
      .input("err", sql.VarChar, message.slice(0, 500))
      .query(`
        UPDATE dbo.dts_pitx_payload SET
          status = 'failed', retry_count = @count, last_error = @err,
          next_retry_at = NULL, updated_at = SYSDATETIME()
        WHERE GUESTCHECKID = @id
      `);
  }
  return newCount >= maxRetries;
}

/**
 * Creates dbo.dts_pitx_payload if it doesn't exist yet, using every column
 * this app reads or writes. Run from the Install tab against a fresh
 * CheckPostingDB. If your original deployment used a different schema
 * script, prefer that one instead - this is a best-effort recreation.
 */
export async function installCreateTable(cfg: AppConfig): Promise<void> {
  const p = await getLocalPool(cfg);
  await p.request().query(`
    IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'dts_pitx_payload')
    BEGIN
      CREATE TABLE dbo.dts_pitx_payload (
        id INT IDENTITY(1,1) PRIMARY KEY,
        businessdate DATE NOT NULL,
        transdatetime DATETIME2 NULL,
        locationname VARCHAR(255) NULL,
        storenum INT NULL,
        GUESTCHECKID VARCHAR(155) NOT NULL,
        ordertypename VARCHAR(255) NULL,
        receipt_no VARCHAR(155) NULL,
        netsales DECIMAL(18,2) NOT NULL DEFAULT 0,
        vat_12 DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessvat DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessPWD DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessSC DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessEMP DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessNtnlAth DECIMAL(18,2) NOT NULL DEFAULT 0,
        lessSoloparent DECIMAL(18,2) NOT NULL DEFAULT 0,
        voidtotal_amt DECIMAL(18,2) NOT NULL DEFAULT 0,
        voidtotal_qty DECIMAL(18,2) NOT NULL DEFAULT 0,
        gc_sales DECIMAL(18,2) NOT NULL DEFAULT 0,
        gc_excess DECIMAL(18,2) NOT NULL DEFAULT 0,
        otherdiscount DECIMAL(18,2) NOT NULL DEFAULT 0,
        vat DECIMAL(18,2) NOT NULL DEFAULT 0,
        gross_sales DECIMAL(18,2) NOT NULL DEFAULT 0,
        vatable_sales DECIMAL(18,2) NOT NULL DEFAULT 0,
        sc_vat_excempt_sales DECIMAL(18,2) NOT NULL DEFAULT 0,
        other_tax DECIMAL(18,2) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        retry_count INT NOT NULL DEFAULT 0,
        next_retry_at DATETIME2 NULL,
        transaction_id VARCHAR(155) NULL,
        uuid VARCHAR(155) NULL,
        submission_uuid VARCHAR(155) NULL,
        submission_timestamp DATETIME2 NULL,
        submission_checksum VARCHAR(64) NULL,
        transaction_checksum VARCHAR(64) NULL,
        last_error VARCHAR(2000) NULL,
        last_payload_sent NVARCHAR(MAX) NULL,
        last_response_body NVARCHAR(MAX) NULL,
        last_response_code INT NULL,
        last_attempt_at DATETIME2 NULL,
        updated_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        sync_id UNIQUEIDENTIFIER NOT NULL DEFAULT NEWSEQUENTIALID(),
        sync_synced_at DATETIME2 NULL
      );
      CREATE UNIQUE INDEX UX_dts_pitx_payload_receipt_no ON dbo.dts_pitx_payload(receipt_no)
        WHERE receipt_no IS NOT NULL;
      CREATE UNIQUE INDEX UX_dts_pitx_payload_sync_id ON dbo.dts_pitx_payload(sync_id);
      CREATE INDEX IX_dts_pitx_payload_businessdate_status ON dbo.dts_pitx_payload(businessdate, status)
        INCLUDE (locationname, ordertypename, netsales, vat, gc_sales, lessvat, lessPWD, lessSC, lessEMP,
          lessNtnlAth, lessSoloparent, otherdiscount, voidtotal_amt, gc_excess, vatable_sales, sc_vat_excempt_sales);
    END
  `);
}

export interface SalesReport {
  startDate: string;
  endDate: string;
  location: string;
  metrics: Record<string, number>;
  statuses: { total: number; submitted: number; voided: number; pending: number; failed: number };
  promo: { withApproval: number; withoutApproval: number };
  orderTypes: Array<{ orderType: string; netSales: number; voids: number; gcExcess: number }>;
  salesTypes: Array<{ salesType: string; netSales: number }>;
}

const reportIndexEnsured = new WeakSet<ConnectionPool>();

/** One-time per pool: make sure the (businessdate, status) covering index used
 * by the report (and fetchPendingByDate) exists. Existing databases created
 * before this index was added to installCreateTable only have the
 * receipt_no/sync_id unique indexes, which forces a full table scan for every
 * date-range query. Failures are swallowed so a report still generates (via
 * table scan) if the account lacks DDL permission to create the index. */
async function ensureReportIndex(p: ConnectionPool): Promise<void> {
  if (reportIndexEnsured.has(p)) return;
  reportIndexEnsured.add(p);
  try {
    await p.request().query(`
      IF NOT EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = 'IX_dts_pitx_payload_businessdate_status'
          AND object_id = OBJECT_ID('dbo.dts_pitx_payload')
      )
        CREATE INDEX IX_dts_pitx_payload_businessdate_status
        ON dbo.dts_pitx_payload (businessdate, status)
        INCLUDE (locationname, ordertypename, netsales, vat, gc_sales, lessvat, lessPWD, lessSC, lessEMP,
          lessNtnlAth, lessSoloparent, otherdiscount, voidtotal_amt, gc_excess, vatable_sales, sc_vat_excempt_sales);
    `);
  } catch {
    /* index creation is best-effort; queries fall back to a table scan */
  }
}

export async function getSalesReport(cfg: AppConfig, startDate: string, endDate: string): Promise<SalesReport> {
  const p = await getReportPool(cfg);
  await ensureReportIndex(p);
  const locationClause = cfg.filters.locationname ? " AND locationname = @location" : "";
  const submitted = `businessdate BETWEEN @start AND @end AND LOWER(status) = 'submitted'${locationClause}`;
  const range = `businessdate BETWEEN @start AND @end${locationClause}`;
  const base = () => {
    const request = p.request().input("start", sql.Date, startDate).input("end", sql.Date, endDate);
    if (cfg.filters.locationname) request.input("location", sql.VarChar, cfg.filters.locationname);
    return request;
  };
  // Metrics and sales-type totals share the same 'submitted' filter, so they
  // are computed in a single scan; the three remaining scans run in parallel
  // instead of sequentially against the pool.
  const [metricsResult, statusRows, orderTypes] = await Promise.all([
    base().query(`
    SELECT
      ISNULL(SUM(netsales), 0) AS netSales,
      ISNULL(SUM(vat), 0) AS taxCollected,
      ISNULL(SUM(netsales) + SUM(vat), 0) AS totalRevenue,
      ISNULL(SUM(gc_sales), 0) AS serviceCharge,
      ISNULL(SUM(lessvat), 0) AS lessVat, ISNULL(SUM(lessPWD), 0) AS lessPwd,
      ISNULL(SUM(lessSC), 0) AS lessSenior, ISNULL(SUM(lessEMP), 0) AS employeeDiscount,
      ISNULL(SUM(lessNtnlAth), 0) AS nationalAthlete, ISNULL(SUM(lessSoloparent), 0) AS soloParent,
      ISNULL(SUM(otherdiscount), 0) AS otherDiscount,
      ISNULL(SUM(vatable_sales), 0) AS vatable,
      ISNULL(SUM(sc_vat_excempt_sales), 0) AS vatExempt
    FROM dbo.dts_pitx_payload WHERE ${submitted}
  `),
    base().query(`SELECT LOWER(status) AS status, COUNT(*) AS count FROM dbo.dts_pitx_payload WHERE ${range} GROUP BY LOWER(status)`),
    base().query(`
    SELECT CASE WHEN LOWER(ISNULL(ordertypename, '')) LIKE '%pwd%' THEN 'PWD'
      WHEN LOWER(ISNULL(ordertypename, '')) LIKE '%senior%' OR LOWER(ISNULL(ordertypename, '')) LIKE '%citizen%' THEN 'Senior Citizen'
      ELSE ISNULL(ordertypename, 'Standard') END AS orderType,
      ISNULL(SUM(netsales), 0) AS netSales,
      ISNULL(SUM(voidtotal_amt), 0) AS voids, ISNULL(SUM(gc_excess), 0) AS gcExcess
    FROM dbo.dts_pitx_payload WHERE ${range}
    GROUP BY CASE WHEN LOWER(ISNULL(ordertypename, '')) LIKE '%pwd%' THEN 'PWD'
      WHEN LOWER(ISNULL(ordertypename, '')) LIKE '%senior%' OR LOWER(ISNULL(ordertypename, '')) LIKE '%citizen%' THEN 'Senior Citizen'
      ELSE ISNULL(ordertypename, 'Standard') END ORDER BY orderType
  `),
  ]);
  const metrics = metricsResult.recordset[0];
  const statusRowsList = statusRows.recordset;
  const orderTypesList = orderTypes.recordset;
  const statuses = { total: 0, submitted: 0, voided: 0, pending: 0, failed: 0 };
  for (const row of statusRowsList) if (row.status in statuses) statuses[row.status as keyof typeof statuses] = Number(row.count) || 0;
  statuses.total = statuses.submitted + statuses.voided + statuses.failed;
  const discountTotal = ["lessVat", "lessPwd", "lessSenior", "employeeDiscount", "nationalAthlete", "soloParent", "otherDiscount"]
    .reduce((total, key) => total + (Number(metrics[key]) || 0), 0);
  return {
    startDate, endDate, location: cfg.filters.locationname || "All locations", metrics: { ...metrics, discountTotal }, statuses,
    promo: {
      withApproval: (Number(metrics.nationalAthlete) || 0) + (Number(metrics.soloParent) || 0),
      withoutApproval: 0,
    },
    orderTypes: orderTypesList.map((row: any) => ({ orderType: String(row.orderType), netSales: Number(row.netSales) || 0, voids: Number(row.voids) || 0, gcExcess: Number(row.gcExcess) || 0 })),
    salesTypes: [
      { salesType: "Vatable", netSales: Number(metrics.vatable) || 0 },
      { salesType: "VAT exempt", netSales: Number(metrics.vatExempt) || 0 },
      { salesType: "Zero Rated", netSales: 0 },
    ],
  };
}
