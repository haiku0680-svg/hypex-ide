/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hypex. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

/**
 * Hypex Database Explorer — multi-engine database panel that lets the user
 * browse schema and run queries without installing DBeaver / pgAdmin.
 *
 * Zero runtime deps: each driver is resolved via dynamic `require()` so the
 * user only needs whatever driver(s) match their workflow (SQLite /
 * Postgres / MySQL / MongoDB). When a driver is unavailable we fall back
 * to the matching CLI (`sqlite3`, `psql`, `mysql`, `mongosh`).
 */

const execFile = promisify(cp.execFile);

export type DbEngine = 'sqlite' | 'postgres' | 'mysql' | 'mongodb';

/**
 * Raw JSON shape stored at `.hypex/db/connections.json`.
 */
export interface StoredConnection {
	id: string;
	name: string;
	type: DbEngine;
	// Common network fields.
	host?: string;
	port?: number;
	database?: string;
	user?: string;
	password?: string;
	// SQLite-only.
	path?: string;
	// MongoDB convenience: if set, wins over host/port/etc.
	uri?: string;
}

export interface ConnectionsFile {
	connections: StoredConnection[];
}

/**
 * Live (resolved) connection — env-expanded password + inferred defaults.
 */
export interface ResolvedConnection extends StoredConnection {
	/** Password with `${env:VAR}` substitutions applied. Never logged. */
	resolvedPassword?: string;
}

export type DriverMode = 'native' | 'cli';

/**
 * A connected database. Concrete engines register via the `connect()` path
 * and expose a unified API over a common interface. The `driverMode` tag is
 * surfaced in the UI so the user knows whether a native driver or CLI is in
 * use.
 */
export interface ActiveConnection {
	readonly id: string;
	readonly name: string;
	readonly engine: DbEngine;
	readonly driverMode: DriverMode;
	readonly connectedAt: number;

	listSchemas(): Promise<string[]>;
	listTables(schema?: string): Promise<TableInfo[]>;
	tableColumns(schema: string | undefined, table: string): Promise<ColumnInfo[]>;
	query(sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult>;
	exportSchema(): Promise<string>;
	close(): Promise<void>;
}

export interface TableInfo {
	schema?: string;
	name: string;
	kind: 'table' | 'view' | 'collection';
	columnCount?: number;
	rowCount?: number;
}

export interface ColumnInfo {
	name: string;
	type: string;
	nullable?: boolean;
	primaryKey?: boolean;
}

export interface QueryResult {
	columns: string[];
	rows: Record<string, unknown>[];
	rowCount: number;
	durationMs: number;
	truncated?: boolean;
}

const CONNECTIONS_RELATIVE = path.join('.hypex', 'db', 'connections.json');

/**
 * Expands `${env:VAR}` tokens from the user's environment. Never logs the
 * resolved value.
 */
function expandEnv(value: string | undefined): string | undefined {
	if (!value) return value;
	return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
		const v = process.env[name];
		return v ?? '';
	});
}

function engineIcon(engine: DbEngine): vscode.ThemeIcon {
	switch (engine) {
		case 'sqlite': return new vscode.ThemeIcon('database');
		case 'postgres': return new vscode.ThemeIcon('database');
		case 'mysql': return new vscode.ThemeIcon('database');
		case 'mongodb': return new vscode.ThemeIcon('database');
	}
}

async function isCliAvailable(bin: string): Promise<boolean> {
	// Guard against command injection via user-configurable `bin` (e.g. a
	// profile could set `bin: 'sqlite3; rm -rf ~'`). Only allow simple
	// executable names and use execFile (argv array) instead of exec (shell).
	if (!/^[A-Za-z0-9._+-]+$/.test(bin)) return false;
	const lookup = process.platform === 'win32' ? 'where' : 'which';
	return await new Promise<boolean>(resolve => {
		cp.execFile(lookup, [bin], (err, stdout) => {
			resolve(!err && !!stdout.trim());
		});
	});
}

/**
 * Top-level manager. Owns the on-disk connection profiles, the currently
 * active `ActiveConnection`s (keyed by `id`), and emits change events for
 * the tree view.
 */
export class DatabaseExplorer implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly active = new Map<string, ActiveConnection>();
	private readonly disposables: vscode.Disposable[] = [];
	private stored: StoredConnection[] = [];
	private loaded = false;

	constructor(private readonly workspaceRoot: string) { }

	dispose(): void {
		for (const d of this.disposables) {
			try { d.dispose(); } catch { /* ignore */ }
		}
		for (const c of this.active.values()) {
			void c.close().catch(() => { /* ignore */ });
		}
		this.active.clear();
		this._onDidChange.dispose();
	}

	fire(): void {
		this._onDidChange.fire();
	}

	getConnectionsFilePath(): string {
		return path.join(this.workspaceRoot, CONNECTIONS_RELATIVE);
	}

	async ensureLoaded(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		await this.reload();
	}

	async reload(): Promise<void> {
		const file = this.getConnectionsFilePath();
		try {
			if (!fs.existsSync(file)) {
				this.stored = [];
				this._onDidChange.fire();
				return;
			}
			const raw = await fs.promises.readFile(file, 'utf8');
			const parsed = JSON.parse(raw) as ConnectionsFile;
			this.stored = Array.isArray(parsed.connections) ? parsed.connections : [];
		} catch (e) {
			vscode.window.showWarningMessage(`Hypex DB: failed to load connections.json (${(e as Error).message})`);
			this.stored = [];
		}
		this._onDidChange.fire();
	}

	async saveConnections(): Promise<void> {
		const file = this.getConnectionsFilePath();
		await fs.promises.mkdir(path.dirname(file), { recursive: true });
		const payload: ConnectionsFile = { connections: this.stored };
		await fs.promises.writeFile(file, JSON.stringify(payload, null, '\t'), 'utf8');
		this._onDidChange.fire();
	}

	listProfiles(): StoredConnection[] {
		return [...this.stored];
	}

	getProfile(id: string): StoredConnection | undefined {
		return this.stored.find(c => c.id === id);
	}

	listActive(): ActiveConnection[] {
		return [...this.active.values()];
	}

	getActive(id: string): ActiveConnection | undefined {
		return this.active.get(id);
	}

	isConnected(id: string): boolean {
		return this.active.has(id);
	}

	async addProfile(profile: StoredConnection): Promise<void> {
		await this.ensureLoaded();
		if (this.stored.some(c => c.id === profile.id)) {
			throw new Error(`Connection id already exists: ${profile.id}`);
		}
		this.stored.push(profile);
		await this.saveConnections();
	}

	async removeProfile(id: string): Promise<void> {
		await this.ensureLoaded();
		if (this.active.has(id)) {
			await this.disconnect(id);
		}
		this.stored = this.stored.filter(c => c.id !== id);
		await this.saveConnections();
	}

	/**
	 * Open a connection for a stored profile id. If already connected returns
	 * the existing one. Resolves env tokens in the password field.
	 */
	async connect(id: string): Promise<ActiveConnection> {
		await this.ensureLoaded();
		const existing = this.active.get(id);
		if (existing) return existing;

		const profile = this.getProfile(id);
		if (!profile) {
			throw new Error(`Unknown connection id: ${id}`);
		}
		const resolved: ResolvedConnection = {
			...profile,
			resolvedPassword: expandEnv(profile.password)
		};

		let conn: ActiveConnection;
		switch (profile.type) {
			case 'sqlite':
				conn = await openSqlite(resolved, this.workspaceRoot);
				break;
			case 'postgres':
				conn = await openPostgres(resolved);
				break;
			case 'mysql':
				conn = await openMysql(resolved);
				break;
			case 'mongodb':
				conn = await openMongo(resolved);
				break;
			default:
				throw new Error(`Unsupported engine: ${(profile as StoredConnection).type}`);
		}

		this.active.set(id, conn);
		this._onDidChange.fire();
		return conn;
	}

	async disconnect(id: string): Promise<void> {
		const conn = this.active.get(id);
		if (!conn) return;
		this.active.delete(id);
		try { await conn.close(); } catch { /* ignore */ }
		this._onDidChange.fire();
	}

	/**
	 * Execute a query against an active connection. Does NOT enforce SELECT-
	 * only (that's the caller's job). For the agent tool path, see the
	 * `query_database` tool which layers SELECT validation on top of this.
	 */
	async query(id: string, sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult> {
		const conn = this.active.get(id);
		if (!conn) {
			throw new Error(`Not connected: ${id}. Use hypex-agent.db.connect first.`);
		}
		return conn.query(sql, options);
	}
}

/* ------------------------------------------------------------------ */
/*                             SQLite                                  */
/* ------------------------------------------------------------------ */

async function openSqlite(profile: ResolvedConnection, workspaceRoot: string): Promise<ActiveConnection> {
	const relOrAbs = profile.path ?? '';
	if (!relOrAbs) {
		throw new Error('sqlite: "path" is required in the connection profile');
	}
	const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(workspaceRoot, relOrAbs);
	if (!fs.existsSync(abs)) {
		throw new Error(`sqlite: database file not found: ${abs}`);
	}

	// Try better-sqlite3 first (fast, native).
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const mod = require('better-sqlite3');
		const db = new mod(abs, { readonly: false, fileMustExist: true });
		return new SqliteNative(profile.id, profile.name, db);
	} catch { /* fall through */ }

	if (!(await isCliAvailable('sqlite3'))) {
		throw new Error('sqlite: install `better-sqlite3` (npm) or add the `sqlite3` CLI to PATH to use this connection.');
	}
	return new SqliteCli(profile.id, profile.name, abs);
}

type AnySqliteDb = {
	prepare(sql: string): { all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown; columns(): { name: string }[] };
	exec(sql: string): void;
	close(): void;
};

class SqliteNative implements ActiveConnection {
	readonly engine: DbEngine = 'sqlite';
	readonly driverMode: DriverMode = 'native';
	readonly connectedAt = Date.now();

	constructor(readonly id: string, readonly name: string, private readonly db: AnySqliteDb) { }

	async listSchemas(): Promise<string[]> { return ['main']; }

	async listTables(): Promise<TableInfo[]> {
		const rows = this.db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; type: string }[];
		const out: TableInfo[] = [];
		for (const r of rows) {
			let rowCount: number | undefined;
			let columnCount: number | undefined;
			try {
				const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM "${r.name.replace(/"/g, '""')}"`).all() as { c: number }[];
				rowCount = countRow[0]?.c;
				const cols = this.db.prepare(`PRAGMA table_info("${r.name.replace(/"/g, '""')}")`).all() as unknown[];
				columnCount = cols.length;
			} catch { /* ignore */ }
			out.push({ name: r.name, kind: r.type === 'view' ? 'view' : 'table', columnCount, rowCount });
		}
		return out;
	}

	async tableColumns(_schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const rows = this.db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as { name: string; type: string; notnull: number; pk: number }[];
		return rows.map(r => ({ name: r.name, type: r.type, nullable: r.notnull === 0, primaryKey: r.pk > 0 }));
	}

	async query(sql: string, options?: { maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const stmt = this.db.prepare(sql);
		let rows: Record<string, unknown>[] = [];
		let columns: string[] = [];
		try {
			const all = stmt.all() as Record<string, unknown>[];
			rows = all.slice(0, maxRows);
			columns = rows.length > 0 ? Object.keys(rows[0]) : (() => {
				try { return stmt.columns().map(c => c.name); } catch { return []; }
			})();
		} catch {
			// Non-SELECT: fall back to run() so we still commit writes via UI editor.
			this.db.exec(sql);
		}
		return {
			columns, rows,
			rowCount: rows.length,
			durationMs: Date.now() - t0,
			truncated: rows.length >= maxRows
		};
	}

	async exportSchema(): Promise<string> {
		const rows = this.db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as { sql: string }[];
		return rows.map(r => `${r.sql};`).join('\n\n');
	}

	async close(): Promise<void> {
		try { this.db.close(); } catch { /* ignore */ }
	}
}

class SqliteCli implements ActiveConnection {
	readonly engine: DbEngine = 'sqlite';
	readonly driverMode: DriverMode = 'cli';
	readonly connectedAt = Date.now();

	constructor(readonly id: string, readonly name: string, private readonly dbPath: string) { }

	private async run(sql: string, timeoutMs = 30_000): Promise<Record<string, unknown>[]> {
		const { stdout } = await execFile('sqlite3', ['-json', this.dbPath, sql], {
			timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024
		});
		const trimmed = stdout.trim();
		if (!trimmed) return [];
		return JSON.parse(trimmed) as Record<string, unknown>[];
	}

	async listSchemas(): Promise<string[]> { return ['main']; }

	async listTables(): Promise<TableInfo[]> {
		const rows = await this.run("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name");
		return rows.map(r => ({ name: String(r.name), kind: r.type === 'view' ? 'view' : 'table' as const }));
	}

	async tableColumns(_schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const rows = await this.run(`PRAGMA table_info("${table.replace(/"/g, '""')}")`);
		return rows.map(r => ({
			name: String(r.name),
			type: String(r.type),
			nullable: Number(r.notnull) === 0,
			primaryKey: Number(r.pk) > 0
		}));
	}

	async query(sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const rows = (await this.run(sql, options?.timeoutMs ?? 30_000)).slice(0, maxRows);
		const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
		return { columns, rows, rowCount: rows.length, durationMs: Date.now() - t0, truncated: rows.length >= maxRows };
	}

	async exportSchema(): Promise<string> {
		const rows = await this.run("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name");
		return rows.map(r => `${String(r.sql)};`).join('\n\n');
	}

	async close(): Promise<void> { /* no-op */ }
}

/* ------------------------------------------------------------------ */
/*                            Postgres                                 */
/* ------------------------------------------------------------------ */

interface PgClientLike {
	connect(): Promise<void>;
	end(): Promise<void>;
	query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; fields: { name: string }[] }>;
}

async function openPostgres(profile: ResolvedConnection): Promise<ActiveConnection> {
	// Try `pg` dynamic require.
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const pg = require('pg');
		const client: PgClientLike = new pg.Client({
			host: profile.host,
			port: profile.port ?? 5432,
			database: profile.database,
			user: profile.user,
			password: profile.resolvedPassword
		});
		await client.connect();
		return new PostgresNative(profile.id, profile.name, client);
	} catch { /* fall through */ }

	if (!(await isCliAvailable('psql'))) {
		throw new Error('postgres: install the `pg` npm driver or add `psql` to PATH to use this connection.');
	}
	return new PostgresCli(profile);
}

class PostgresNative implements ActiveConnection {
	readonly engine: DbEngine = 'postgres';
	readonly driverMode: DriverMode = 'native';
	readonly connectedAt = Date.now();

	constructor(readonly id: string, readonly name: string, private readonly client: PgClientLike) { }

	async listSchemas(): Promise<string[]> {
		const r = await this.client.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY schema_name");
		return r.rows.map(row => String(row.schema_name));
	}

	async listTables(schema = 'public'): Promise<TableInfo[]> {
		const r = await this.client.query(
			`SELECT t.table_schema, t.table_name, t.table_type,
			        (SELECT COUNT(*) FROM information_schema.columns c WHERE c.table_schema=t.table_schema AND c.table_name=t.table_name) AS col_count,
			        (SELECT reltuples::bigint FROM pg_class WHERE oid = (quote_ident(t.table_schema)||'.'||quote_ident(t.table_name))::regclass) AS row_est
			 FROM information_schema.tables t WHERE t.table_schema = $1 ORDER BY t.table_name`,
			[schema]
		);
		return r.rows.map(row => ({
			schema: String(row.table_schema),
			name: String(row.table_name),
			kind: String(row.table_type).toLowerCase().includes('view') ? 'view' as const : 'table' as const,
			columnCount: Number(row.col_count ?? 0),
			rowCount: row.row_est !== null && row.row_est !== undefined ? Number(row.row_est) : undefined
		}));
	}

	async tableColumns(schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const r = await this.client.query(
			`SELECT column_name, data_type, is_nullable
			 FROM information_schema.columns
			 WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
			[schema ?? 'public', table]
		);
		return r.rows.map(row => ({
			name: String(row.column_name),
			type: String(row.data_type),
			nullable: String(row.is_nullable) === 'YES'
		}));
	}

	async query(sql: string, options?: { maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const r = await this.client.query(sql);
		const rows = r.rows.slice(0, maxRows);
		const columns = r.fields?.length > 0 ? r.fields.map(f => f.name) : (rows.length > 0 ? Object.keys(rows[0]) : []);
		return { columns, rows, rowCount: rows.length, durationMs: Date.now() - t0, truncated: rows.length >= maxRows };
	}

	async exportSchema(): Promise<string> {
		// Best-effort: list CREATE TABLE via information_schema. A full pg_dump
		// equivalent is out of scope; this is a readable summary.
		const tables = await this.listTables();
		const parts: string[] = [];
		for (const t of tables) {
			const cols = await this.tableColumns(t.schema, t.name);
			const colDefs = cols.map(c => `\t${c.name} ${c.type}${c.nullable === false ? ' NOT NULL' : ''}`).join(',\n');
			parts.push(`CREATE TABLE ${t.schema}.${t.name} (\n${colDefs}\n);`);
		}
		return parts.join('\n\n');
	}

	async close(): Promise<void> {
		try { await this.client.end(); } catch { /* ignore */ }
	}
}

class PostgresCli implements ActiveConnection {
	readonly engine: DbEngine = 'postgres';
	readonly driverMode: DriverMode = 'cli';
	readonly connectedAt = Date.now();
	readonly id: string;
	readonly name: string;

	constructor(private readonly profile: ResolvedConnection) {
		this.id = profile.id;
		this.name = profile.name;
	}

	private psqlArgs(): string[] {
		const a: string[] = [];
		if (this.profile.host) a.push('-h', this.profile.host);
		if (this.profile.port) a.push('-p', String(this.profile.port));
		if (this.profile.user) a.push('-U', this.profile.user);
		if (this.profile.database) a.push('-d', this.profile.database);
		a.push('-A', '-t', '-F', '\t', '--csv');
		return a;
	}

	private async run(sql: string, timeoutMs = 30_000): Promise<Record<string, unknown>[]> {
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (this.profile.resolvedPassword) {
			env.PGPASSWORD = this.profile.resolvedPassword;
		}
		const { stdout } = await execFile('psql', [...this.psqlArgs(), '-c', sql], {
			timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env
		});
		return parseCsv(stdout);
	}

	async listSchemas(): Promise<string[]> {
		const rows = await this.run("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('pg_catalog','information_schema','pg_toast') ORDER BY schema_name");
		return rows.map(r => String(r.schema_name));
	}

	async listTables(schema = 'public'): Promise<TableInfo[]> {
		const rows = await this.run(`SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = '${schema.replace(/'/g, "''")}' ORDER BY table_name`);
		return rows.map(r => ({
			schema: String(r.table_schema),
			name: String(r.table_name),
			kind: String(r.table_type).toLowerCase().includes('view') ? 'view' as const : 'table' as const
		}));
	}

	async tableColumns(schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const s = (schema ?? 'public').replace(/'/g, "''");
		const t = table.replace(/'/g, "''");
		const rows = await this.run(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = '${s}' AND table_name = '${t}' ORDER BY ordinal_position`);
		return rows.map(r => ({
			name: String(r.column_name),
			type: String(r.data_type),
			nullable: String(r.is_nullable) === 'YES'
		}));
	}

	async query(sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const rows = (await this.run(sql, options?.timeoutMs ?? 30_000)).slice(0, maxRows);
		const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
		return { columns, rows, rowCount: rows.length, durationMs: Date.now() - t0, truncated: rows.length >= maxRows };
	}

	async exportSchema(): Promise<string> {
		// psql `\d` isn't great for a text dump. Emit a column-based summary.
		const tables = await this.listTables();
		const parts: string[] = [];
		for (const t of tables) {
			const cols = await this.tableColumns(t.schema, t.name);
			const colDefs = cols.map(c => `\t${c.name} ${c.type}${c.nullable === false ? ' NOT NULL' : ''}`).join(',\n');
			parts.push(`CREATE TABLE ${t.schema}.${t.name} (\n${colDefs}\n);`);
		}
		return parts.join('\n\n');
	}

	async close(): Promise<void> { /* no-op */ }
}

/* ------------------------------------------------------------------ */
/*                              MySQL                                  */
/* ------------------------------------------------------------------ */

interface MysqlConnLike {
	execute(sql: string, params?: unknown[]): Promise<[Record<string, unknown>[], { name: string }[]]>;
	end(): Promise<void>;
}

async function openMysql(profile: ResolvedConnection): Promise<ActiveConnection> {
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const mysql = require('mysql2/promise');
		const conn: MysqlConnLike = await mysql.createConnection({
			host: profile.host,
			port: profile.port ?? 3306,
			user: profile.user,
			password: profile.resolvedPassword,
			database: profile.database,
			multipleStatements: false
		});
		return new MysqlNative(profile.id, profile.name, conn, profile.database ?? '');
	} catch { /* fall through */ }

	if (!(await isCliAvailable('mysql'))) {
		throw new Error('mysql: install the `mysql2` npm driver or add `mysql` to PATH to use this connection.');
	}
	return new MysqlCli(profile);
}

class MysqlNative implements ActiveConnection {
	readonly engine: DbEngine = 'mysql';
	readonly driverMode: DriverMode = 'native';
	readonly connectedAt = Date.now();

	constructor(readonly id: string, readonly name: string, private readonly conn: MysqlConnLike, private readonly defaultDb: string) { }

	async listSchemas(): Promise<string[]> {
		const [rows] = await this.conn.execute("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY schema_name");
		return rows.map(r => String((r as Record<string, unknown>).schema_name ?? (r as Record<string, unknown>).SCHEMA_NAME));
	}

	async listTables(schema?: string): Promise<TableInfo[]> {
		const db = schema ?? this.defaultDb;
		if (!db) return [];
		const [rows] = await this.conn.execute(
			`SELECT table_name, table_type,
			        (SELECT COUNT(*) FROM information_schema.columns c WHERE c.table_schema = ? AND c.table_name = t.table_name) AS col_count,
			        table_rows AS row_est
			 FROM information_schema.tables t WHERE table_schema = ? ORDER BY table_name`,
			[db, db]
		);
		return rows.map(r => {
			const row = r as Record<string, unknown>;
			return {
				schema: db,
				name: String(row.table_name ?? row.TABLE_NAME),
				kind: String(row.table_type ?? row.TABLE_TYPE).toLowerCase().includes('view') ? 'view' as const : 'table' as const,
				columnCount: Number(row.col_count ?? 0),
				rowCount: row.row_est !== null && row.row_est !== undefined ? Number(row.row_est) : undefined
			};
		});
	}

	async tableColumns(schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const db = schema ?? this.defaultDb;
		const [rows] = await this.conn.execute(
			"SELECT column_name, data_type, is_nullable, column_key FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
			[db, table]
		);
		return rows.map(r => {
			const row = r as Record<string, unknown>;
			return {
				name: String(row.column_name ?? row.COLUMN_NAME),
				type: String(row.data_type ?? row.DATA_TYPE),
				nullable: String(row.is_nullable ?? row.IS_NULLABLE) === 'YES',
				primaryKey: String(row.column_key ?? row.COLUMN_KEY) === 'PRI'
			};
		});
	}

	async query(sql: string, options?: { maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const [rows, fields] = await this.conn.execute(sql);
		const arr = Array.isArray(rows) ? rows as Record<string, unknown>[] : [];
		const slice = arr.slice(0, maxRows);
		const columns = fields?.length > 0 ? fields.map(f => f.name) : (slice.length > 0 ? Object.keys(slice[0]) : []);
		return { columns, rows: slice, rowCount: slice.length, durationMs: Date.now() - t0, truncated: slice.length >= maxRows };
	}

	async exportSchema(): Promise<string> {
		const tables = await this.listTables();
		const parts: string[] = [];
		for (const t of tables) {
			const cols = await this.tableColumns(t.schema, t.name);
			const colDefs = cols.map(c => `\t\`${c.name}\` ${c.type}${c.nullable === false ? ' NOT NULL' : ''}${c.primaryKey ? ' PRIMARY KEY' : ''}`).join(',\n');
			parts.push(`CREATE TABLE \`${t.name}\` (\n${colDefs}\n);`);
		}
		return parts.join('\n\n');
	}

	async close(): Promise<void> {
		try { await this.conn.end(); } catch { /* ignore */ }
	}
}

class MysqlCli implements ActiveConnection {
	readonly engine: DbEngine = 'mysql';
	readonly driverMode: DriverMode = 'cli';
	readonly connectedAt = Date.now();
	readonly id: string;
	readonly name: string;

	constructor(private readonly profile: ResolvedConnection) {
		this.id = profile.id;
		this.name = profile.name;
	}

	private async run(sql: string, timeoutMs = 30_000): Promise<Record<string, unknown>[]> {
		const env: NodeJS.ProcessEnv = { ...process.env };
		const args: string[] = [];
		if (this.profile.host) args.push('-h', this.profile.host);
		if (this.profile.port) args.push('-P', String(this.profile.port));
		if (this.profile.user) args.push('-u', this.profile.user);
		if (this.profile.resolvedPassword) {
			// Pass via MYSQL_PWD env to avoid leaking into process listings.
			env.MYSQL_PWD = this.profile.resolvedPassword;
		}
		if (this.profile.database) args.push(this.profile.database);
		args.push('--batch', '-e', sql);
		const { stdout } = await execFile('mysql', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env });
		// Default batch output is TSV with a header row.
		return parseTsv(stdout);
	}

	async listSchemas(): Promise<string[]> {
		const rows = await this.run("SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY schema_name");
		return rows.map(r => String(r.schema_name));
	}

	async listTables(schema?: string): Promise<TableInfo[]> {
		const db = schema ?? this.profile.database ?? '';
		if (!db) return [];
		const rows = await this.run(`SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = '${db.replace(/'/g, "''")}' ORDER BY table_name`);
		return rows.map(r => ({
			schema: db,
			name: String(r.table_name),
			kind: String(r.table_type).toLowerCase().includes('view') ? 'view' as const : 'table' as const
		}));
	}

	async tableColumns(schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const db = (schema ?? this.profile.database ?? '').replace(/'/g, "''");
		const t = table.replace(/'/g, "''");
		const rows = await this.run(`SELECT column_name, data_type, is_nullable, column_key FROM information_schema.columns WHERE table_schema = '${db}' AND table_name = '${t}' ORDER BY ordinal_position`);
		return rows.map(r => ({
			name: String(r.column_name),
			type: String(r.data_type),
			nullable: String(r.is_nullable) === 'YES',
			primaryKey: String(r.column_key) === 'PRI'
		}));
	}

	async query(sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const rows = (await this.run(sql, options?.timeoutMs ?? 30_000)).slice(0, maxRows);
		const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
		return { columns, rows, rowCount: rows.length, durationMs: Date.now() - t0, truncated: rows.length >= maxRows };
	}

	async exportSchema(): Promise<string> {
		const tables = await this.listTables();
		const parts: string[] = [];
		for (const t of tables) {
			const cols = await this.tableColumns(t.schema, t.name);
			const colDefs = cols.map(c => `\t\`${c.name}\` ${c.type}${c.nullable === false ? ' NOT NULL' : ''}${c.primaryKey ? ' PRIMARY KEY' : ''}`).join(',\n');
			parts.push(`CREATE TABLE \`${t.name}\` (\n${colDefs}\n);`);
		}
		return parts.join('\n\n');
	}

	async close(): Promise<void> { /* no-op */ }
}

/* ------------------------------------------------------------------ */
/*                             MongoDB                                 */
/* ------------------------------------------------------------------ */

interface MongoClientLike {
	connect(): Promise<void>;
	close(): Promise<void>;
	db(name?: string): {
		listCollections(filter?: unknown, options?: unknown): { toArray(): Promise<{ name: string; type?: string }[]> };
		collection(name: string): {
			find(q?: unknown, opts?: { limit?: number }): { limit(n: number): { toArray(): Promise<Record<string, unknown>[]> }; toArray(): Promise<Record<string, unknown>[]> };
			estimatedDocumentCount(): Promise<number>;
			findOne(q?: unknown): Promise<Record<string, unknown> | null>;
		};
	};
}

async function openMongo(profile: ResolvedConnection): Promise<ActiveConnection> {
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const mongo = require('mongodb');
		const uri = profile.uri ?? buildMongoUri(profile);
		const client: MongoClientLike = new mongo.MongoClient(uri);
		await client.connect();
		return new MongoNative(profile.id, profile.name, client, profile.database ?? 'test');
	} catch { /* fall through */ }

	if (!(await isCliAvailable('mongosh'))) {
		throw new Error('mongodb: install the `mongodb` npm driver or add `mongosh` to PATH to use this connection.');
	}
	return new MongoCli(profile);
}

function buildMongoUri(p: ResolvedConnection): string {
	const userInfo = p.user ? `${encodeURIComponent(p.user)}${p.resolvedPassword ? ':' + encodeURIComponent(p.resolvedPassword) : ''}@` : '';
	const hostPort = `${p.host ?? 'localhost'}${p.port ? ':' + p.port : ''}`;
	const db = p.database ?? '';
	return `mongodb://${userInfo}${hostPort}/${db}`;
}

class MongoNative implements ActiveConnection {
	readonly engine: DbEngine = 'mongodb';
	readonly driverMode: DriverMode = 'native';
	readonly connectedAt = Date.now();

	constructor(readonly id: string, readonly name: string, private readonly client: MongoClientLike, private readonly dbName: string) { }

	async listSchemas(): Promise<string[]> { return [this.dbName]; }

	async listTables(): Promise<TableInfo[]> {
		const db = this.client.db(this.dbName);
		const cols = await db.listCollections({}, {}).toArray();
		const out: TableInfo[] = [];
		for (const c of cols) {
			let rowCount: number | undefined;
			try { rowCount = await db.collection(c.name).estimatedDocumentCount(); } catch { /* ignore */ }
			out.push({ schema: this.dbName, name: c.name, kind: 'collection', rowCount });
		}
		return out;
	}

	async tableColumns(_schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		// Mongo is schemaless — probe one document.
		const db = this.client.db(this.dbName);
		const doc = await db.collection(table).findOne({});
		if (!doc) return [];
		return Object.entries(doc).map(([name, v]) => ({ name, type: typeof v }));
	}

	async query(sql: string, options?: { maxRows?: number }): Promise<QueryResult> {
		// Treat `sql` as either `db.collection.find(...)` style or a collection name.
		// Minimal dialect: if the "sql" is just an identifier, we treat it as
		// "show me the first N docs of collection X". Otherwise, return an error.
		const maxRows = options?.maxRows ?? 500;
		const t0 = Date.now();
		const m = sql.trim().match(/^(?:SELECT\s+\*\s+FROM\s+)?([A-Za-z_][A-Za-z0-9_.]*)(?:\s+LIMIT\s+(\d+))?\s*;?$/i);
		if (!m) {
			throw new Error('mongodb: only `<collection>` or `SELECT * FROM <collection> [LIMIT N]` is supported in the query editor. Use the native driver directly for rich queries.');
		}
		const col = m[1];
		const lim = m[2] ? Math.min(parseInt(m[2], 10), maxRows) : maxRows;
		const db = this.client.db(this.dbName);
		const docs = await db.collection(col).find({}).limit(lim).toArray();
		const columns = docs.length > 0 ? Object.keys(docs[0]) : [];
		return { columns, rows: docs, rowCount: docs.length, durationMs: Date.now() - t0, truncated: docs.length >= lim };
	}

	async exportSchema(): Promise<string> {
		const tables = await this.listTables();
		const parts: string[] = [];
		for (const t of tables) {
			const cols = await this.tableColumns(undefined, t.name);
			parts.push(`// collection: ${t.name}${t.rowCount !== undefined ? ` (~${t.rowCount} docs)` : ''}\n${cols.map(c => `//   ${c.name}: ${c.type}`).join('\n')}`);
		}
		return parts.join('\n\n');
	}

	async close(): Promise<void> {
		try { await this.client.close(); } catch { /* ignore */ }
	}
}

class MongoCli implements ActiveConnection {
	readonly engine: DbEngine = 'mongodb';
	readonly driverMode: DriverMode = 'cli';
	readonly connectedAt = Date.now();
	readonly id: string;
	readonly name: string;

	constructor(private readonly profile: ResolvedConnection) {
		this.id = profile.id;
		this.name = profile.name;
	}

	private async run(js: string, timeoutMs = 30_000): Promise<string> {
		const uri = this.profile.uri ?? buildMongoUri(this.profile);
		const { stdout } = await execFile('mongosh', [uri, '--quiet', '--json=relaxed', '--eval', js], {
			timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024
		});
		return stdout;
	}

	async listSchemas(): Promise<string[]> { return [this.profile.database ?? 'test']; }

	async listTables(): Promise<TableInfo[]> {
		const out = await this.run('JSON.stringify(db.getCollectionInfos().map(c => ({ name: c.name, type: c.type })))');
		try {
			const parsed = JSON.parse(out) as { name: string; type?: string }[];
			return parsed.map(p => ({
				schema: this.profile.database ?? 'test',
				name: p.name,
				kind: 'collection' as const
			}));
		} catch {
			return [];
		}
	}

	async tableColumns(_schema: string | undefined, table: string): Promise<ColumnInfo[]> {
		const out = await this.run(`const d=db['${table.replace(/'/g, "\\'")}'].findOne(); JSON.stringify(d ? Object.keys(d).map(k => ({name:k, type: typeof d[k]})) : [])`);
		try {
			return JSON.parse(out) as ColumnInfo[];
		} catch {
			return [];
		}
	}

	async query(sql: string, options?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult> {
		const maxRows = options?.maxRows ?? 500;
		const m = sql.trim().match(/^(?:SELECT\s+\*\s+FROM\s+)?([A-Za-z_][A-Za-z0-9_.]*)(?:\s+LIMIT\s+(\d+))?\s*;?$/i);
		if (!m) {
			throw new Error('mongodb: only `<collection>` or `SELECT * FROM <collection> [LIMIT N]` is supported.');
		}
		const col = m[1];
		const lim = m[2] ? Math.min(parseInt(m[2], 10), maxRows) : maxRows;
		const t0 = Date.now();
		const out = await this.run(`JSON.stringify(db['${col.replace(/'/g, "\\'")}'].find().limit(${lim}).toArray())`, options?.timeoutMs);
		let docs: Record<string, unknown>[] = [];
		try { docs = JSON.parse(out) as Record<string, unknown>[]; } catch { /* ignore */ }
		const columns = docs.length > 0 ? Object.keys(docs[0]) : [];
		return { columns, rows: docs, rowCount: docs.length, durationMs: Date.now() - t0, truncated: docs.length >= lim };
	}

	async exportSchema(): Promise<string> {
		const tables = await this.listTables();
		return tables.map(t => `// collection: ${t.name}`).join('\n');
	}

	async close(): Promise<void> { /* no-op */ }
}

/* ------------------------------------------------------------------ */
/*                    Tiny CSV / TSV parsers                           */
/* ------------------------------------------------------------------ */

/**
 * psql --csv output parser. Handles double-quoted fields with embedded
 * commas / newlines / "" escapes. First row is the header.
 */
export function parseCsv(input: string): Record<string, unknown>[] {
	const lines = tokenizeCsvRows(input, ',');
	if (lines.length === 0) return [];
	const header = lines[0];
	return lines.slice(1).map(row => {
		const obj: Record<string, unknown> = {};
		for (let i = 0; i < header.length; i++) {
			obj[header[i]] = row[i] ?? '';
		}
		return obj;
	});
}

/**
 * mysql --batch output: tab-separated, first row is header. No quoting,
 * backslash-escaped newlines/tabs in values.
 */
export function parseTsv(input: string): Record<string, unknown>[] {
	const trimmed = input.replace(/\r/g, '');
	const lines = trimmed.split('\n').filter(l => l.length > 0);
	if (lines.length === 0) return [];
	const header = lines[0].split('\t');
	return lines.slice(1).map(line => {
		const parts = line.split('\t');
		const obj: Record<string, unknown> = {};
		for (let i = 0; i < header.length; i++) {
			let v = parts[i] ?? '';
			v = v.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
			obj[header[i]] = v === 'NULL' ? null : v;
		}
		return obj;
	});
}

function tokenizeCsvRows(input: string, sep: string): string[][] {
	const out: string[][] = [];
	let row: string[] = [];
	let cur = '';
	let inQ = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (inQ) {
			if (ch === '"') {
				if (input[i + 1] === '"') { cur += '"'; i++; }
				else { inQ = false; }
			} else {
				cur += ch;
			}
		} else {
			if (ch === '"') { inQ = true; }
			else if (ch === sep) { row.push(cur); cur = ''; }
			else if (ch === '\r') { /* skip */ }
			else if (ch === '\n') {
				row.push(cur); cur = '';
				if (row.length > 1 || row[0] !== '') out.push(row);
				row = [];
			} else {
				cur += ch;
			}
		}
	}
	if (cur.length > 0 || row.length > 0) {
		row.push(cur);
		if (row.length > 1 || row[0] !== '') out.push(row);
	}
	return out;
}

/* ------------------------------------------------------------------ */
/*                          Singleton holder                           */
/* ------------------------------------------------------------------ */

let _singleton: DatabaseExplorer | undefined;

export function getDatabaseExplorer(): DatabaseExplorer | undefined {
	return _singleton;
}

export function initDatabaseExplorer(workspaceRoot: string): DatabaseExplorer {
	if (_singleton) return _singleton;
	_singleton = new DatabaseExplorer(workspaceRoot);
	void _singleton.ensureLoaded();
	return _singleton;
}

export { engineIcon };
