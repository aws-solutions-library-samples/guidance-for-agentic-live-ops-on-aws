// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import { CfnDatabase, CfnTable } from "aws-cdk-lib/aws-glue";
import { CfnWorkGroup } from "aws-cdk-lib/aws-athena";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Effect, IRole, Policy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";
import { NagSuppressions } from "cdk-nag";

/** Column definition for a Glue table */
export interface ColumnDef {
    name: string;
    type: string;
    /** Written to the Glue column comment */
    comment?: string;
}

/** Partition key, resolved with Athena partition projection */
export interface PartitionKeyDef {
    name: string;
    type: "date" | "enum";
    /** date: folder format, for example "yyyy-MM-dd" */
    format?: string;
    /** date: "<start>,<end>" in the same format, for example "2024-01-01,NOW" */
    range?: string;
    /** date: step between partitions (default "daily") */
    interval?: "daily" | "hourly";
    /** enum: allowed values */
    values?: string[];
}

/** Iceberg table already registered in the customer's Glue catalog */
export interface GlueTableRef {
    database: string;
    table: string;
    /** Owner account of a table shared through a resource link */
    ownerAccountId?: string;
    /** Database name in the owner account */
    ownerDatabase?: string;
}

/** Join column for schema docs, for example player_id references players.player_id */
export interface RelationshipDef {
    column: string;
    references: string;
}

/** Table schema definition for Glue catalog */
export interface TableDef {
    name: string;
    /** Legacy field. When set, must be "athena/<name>/" */
    s3Prefix?: string;
    columns?: ColumnDef[];
    /** Data format (default "csv") */
    format?: "csv" | "json" | "parquet" | "iceberg";
    /** Full s3:// URI of the data. Default: athena/<name>/ in the data bucket */
    location?: string;
    /** Iceberg only: the customer's Glue table */
    glueTable?: GlueTableRef;
    partitionKeys?: PartitionKeyDef[];
    /** Folder pattern for partitions not stored as key=value/. Must start with location */
    locationTemplate?: string;
    description?: string;
    relationships?: RelationshipDef[];
}

/** Athena cost controls */
export interface CostControlsDef {
    /** Per-query scan limit in bytes (default 100 MB) */
    bytesScannedCutoffPerQuery?: number;
    /** Optional daily scan limit in bytes. Requires alertEmail */
    dailyScanLimitBytes?: number;
    /** Email notified when the daily limit is crossed. Requires dailyScanLimitBytes */
    alertEmail?: string;
}

export interface AnalyticsProps extends CostControlsDef {
    /** S3 bucket containing the data files */
    dataBucket: Bucket;
    /** Table definitions — driven from cdk.json context */
    tables: TableDef[];
    /** Optional override for the Glue database / Athena workgroup name (default: "liveops") */
    databaseName?: string;
}

const DEFAULT_BYTES_SCANNED_CUTOFF = 100_000_000;

/** Parse "s3://bucket/prefix" into its parts */
function parseS3Uri(uri: string): { bucket: string; prefix: string } | undefined {
    const match = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(\/.*)?$/.exec(uri);
    if (!match) return undefined;
    return { bucket: match[1], prefix: (match[2] ?? "/").slice(1) };
}

/** Database a table resolves to */
function tableDatabase(table: TableDef, databaseName: string): string {
    return table.format === "iceberg" && table.glueTable ? table.glueTable.database : databaseName;
}

/**
 * Check every table definition and throw one error that lists each problem,
 * naming the table and the field.
 */
export function validateTables(tables: TableDef[], databaseName: string): void {
    const errors: string[] = [];
    const seen = new Set<string>();

    for (const table of tables) {
        const name = table.name ?? "<unnamed>";
        const fail = (field: string, msg: string) =>
            errors.push(`analytics.tables "${name}": ${field}: ${msg}`);

        if (!table.name) fail("name", "is required");
        const isIceberg = table.format === "iceberg";

        if (isIceberg) {
            if (!table.glueTable) fail("glueTable", "is required for Iceberg tables");
            if (!table.location) fail("location", "is required for Iceberg tables");
            if (table.columns?.length)
                fail("columns", "must not be set for Iceberg tables (columns come from Glue)");
            if (table.partitionKeys?.length)
                fail(
                    "partitionKeys",
                    "must not be set for Iceberg tables (Iceberg manages partitions)"
                );
            if (table.locationTemplate)
                fail("locationTemplate", "must not be set for Iceberg tables");
        } else {
            if (!table.columns?.length) fail("columns", "at least one column is required");
            if (table.glueTable) fail("glueTable", "is only allowed for Iceberg tables");
        }

        const ref = table.glueTable;
        if (ref) {
            if (!ref.database || !ref.table) fail("glueTable", "needs database and table");
            if (ref.table && table.name !== ref.table)
                fail("name", `must equal glueTable.table ("${ref.table}")`);
            if ((ref.ownerAccountId === undefined) !== (ref.ownerDatabase === undefined))
                fail("glueTable", "set both ownerAccountId and ownerDatabase, or neither");
            if (ref.ownerAccountId !== undefined && !/^\d{12}$/.test(ref.ownerAccountId))
                fail("glueTable.ownerAccountId", "must be a 12-digit account ID");
            if (ref.database === databaseName)
                fail(
                    "glueTable.database",
                    `must not be the solution's database ("${databaseName}")`
                );
        }

        if (table.s3Prefix !== undefined && table.s3Prefix !== `athena/${table.name}/`)
            fail(
                "s3Prefix",
                `must be "athena/${table.name}/" or unset. Use location for data stored elsewhere`
            );

        if (table.location !== undefined && !parseS3Uri(table.location))
            fail("location", "must be an s3://<bucket>/<prefix> URI");

        if (table.locationTemplate !== undefined) {
            if (!table.location) fail("locationTemplate", "requires location");
            else if (!table.locationTemplate.startsWith(table.location))
                fail("locationTemplate", `must start with location ("${table.location}")`);
        }

        for (const key of table.partitionKeys ?? []) {
            const field = `partitionKeys.${key.name ?? "<unnamed>"}`;
            if (!key.name) fail(field, "name is required");
            if (key.type === "date") {
                if (!key.format) fail(field, "format is required for date keys");
                if (!key.range) fail(field, "range is required for date keys");
                if (key.interval !== undefined && !["daily", "hourly"].includes(key.interval))
                    fail(field, 'interval must be "daily" or "hourly"');
            } else if (key.type === "enum") {
                if (!key.values?.length) fail(field, "values is required for enum keys");
            } else {
                fail(field, 'type must be "date" or "enum"');
            }
        }

        const db = tableDatabase(table, databaseName);
        for (const rel of table.relationships ?? []) {
            const parts = rel.references?.split(".") ?? [];
            if (!rel.column || parts.length < 2 || parts.length > 3)
                fail(
                    "relationships",
                    `"${rel.references}" must be <table>.<column> or <database>.<table>.<column>`
                );
            else if (parts.length === 3 && parts[0] !== db)
                fail(
                    "relationships",
                    `"${rel.references}" points to another database; only joins within "${db}" are supported`
                );
        }

        const key = `${db}.${table.name}`;
        if (seen.has(key)) fail("name", `resolves to "${key}", which another entry already uses`);
        seen.add(key);
    }

    if (errors.length) throw new Error(`Invalid analytics table config:\n- ${errors.join("\n- ")}`);
}

/** Glue table parameters for partition projection */
function projectionParameters(table: TableDef): Record<string, string> {
    if (!table.partitionKeys?.length) return {};
    const params: Record<string, string> = { "projection.enabled": "true" };
    for (const key of table.partitionKeys) {
        const p = `projection.${key.name}`;
        params[`${p}.type`] = key.type;
        if (key.type === "date") {
            params[`${p}.format`] = key.format!;
            params[`${p}.range`] = key.range!;
            params[`${p}.interval`] = "1";
            params[`${p}.interval.unit`] = key.interval === "hourly" ? "HOURS" : "DAYS";
        } else {
            params[`${p}.values`] = key.values!.join(",");
        }
    }
    if (table.locationTemplate) params["storage.location.template"] = table.locationTemplate;
    return params;
}

export class Analytics extends Construct {
    public readonly databaseName: string;
    public readonly workgroupName: string;
    public readonly resultsBucketName: string;
    public readonly dataBucketArn: string;
    /** Every database in cdk.json: the solution's and each Iceberg table's */
    public readonly databaseNames: string[];
    private readonly tables: TableDef[];

    constructor(scope: Construct, id: string, props: AnalyticsProps) {
        super(scope, id);

        const { dataBucket, tables, databaseName = "liveops" } = props;
        const accountId = Stack.of(this).account;

        validateTables(tables, databaseName);
        if ((props.dailyScanLimitBytes === undefined) !== (props.alertEmail === undefined))
            throw new Error("analytics: set both dailyScanLimitBytes and alertEmail, or neither");
        this.tables = tables;
        this.databaseNames = [
            ...new Set([databaseName, ...tables.map((t) => tableDatabase(t, databaseName))]),
        ];

        // Athena query results bucket
        const resultsBucket = new Bucket(this, "AthenaResults", {
            removalPolicy: RemovalPolicy.DESTROY,
            autoDeleteObjects: true,
            lifecycleRules: [{ expiration: Duration.days(7) }],
        });
        this.resultsBucketName = resultsBucket.bucketName;
        this.dataBucketArn = dataBucket.bucketArn;

        NagSuppressions.addResourceSuppressions(
            resultsBucket,
            [
                {
                    id: "AwsSolutions-S1",
                    reason: "Athena query results are ephemeral with 7-day TTL, access logs not required",
                },
            ],
            true
        );

        // Glue database
        this.databaseName = databaseName;
        const glueDatabase = new CfnDatabase(this, "GlueDatabase", {
            catalogId: accountId,
            databaseInput: {
                name: this.databaseName,
                description: "Analytics data catalog",
            },
        });

        // Create Glue tables from config-driven definitions.
        // Iceberg tables stay in the customer's Glue catalog and are only read.
        for (const table of tables) {
            if (table.format === "iceberg") continue;
            const format = table.format ?? "csv";
            const formatSettings = {
                csv: {
                    parameters: {
                        "skip.header.line.count": "1",
                        classification: "csv",
                        delimiter: ",",
                    },
                    inputFormat: "org.apache.hadoop.mapred.TextInputFormat",
                    outputFormat: "org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat",
                    serdeInfo: {
                        serializationLibrary: "org.apache.hadoop.hive.serde2.OpenCSVSerde",
                        parameters: { separatorChar: ",", quoteChar: '"', escapeChar: "\\" },
                    },
                },
                json: {
                    parameters: { classification: "json" },
                    inputFormat: "org.apache.hadoop.mapred.TextInputFormat",
                    outputFormat: "org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat",
                    serdeInfo: {
                        serializationLibrary: "org.openx.data.jsonserde.JsonSerDe",
                        parameters: { "ignore.malformed.json": "TRUE" },
                    },
                },
                parquet: {
                    parameters: { classification: "parquet" },
                    inputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat",
                    outputFormat: "org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat",
                    serdeInfo: {
                        serializationLibrary:
                            "org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe",
                    },
                },
            }[format];

            const partitionKeys = table.partitionKeys?.map((k) => ({
                name: k.name,
                type: "string",
            }));
            // Keep construct IDs stable so existing Glue tables are not replaced
            const glueTable = new CfnTable(this, `Table_${table.name}`, {
                catalogId: accountId,
                databaseName: this.databaseName,
                tableInput: {
                    name: table.name,
                    description: table.description,
                    tableType: "EXTERNAL_TABLE",
                    parameters: { ...formatSettings.parameters, ...projectionParameters(table) },
                    partitionKeys,
                    storageDescriptor: {
                        location:
                            table.location ?? `s3://${dataBucket.bucketName}/athena/${table.name}/`,
                        inputFormat: formatSettings.inputFormat,
                        outputFormat: formatSettings.outputFormat,
                        serdeInfo: formatSettings.serdeInfo,
                        columns: table.columns!.map((c) => ({
                            name: c.name,
                            type: c.type,
                            ...(c.comment !== undefined && { comment: c.comment }),
                        })),
                    },
                },
            });
            glueTable.addDependency(glueDatabase);
        }

        // Athena workgroup
        this.workgroupName = databaseName;

        new CfnWorkGroup(this, "AthenaWorkgroup", {
            name: this.workgroupName,
            recursiveDeleteOption: true,
            workGroupConfiguration: {
                resultConfiguration: {
                    outputLocation: `s3://${resultsBucket.bucketName}/query-results/`,
                },
                enforceWorkGroupConfiguration: true,
                publishCloudWatchMetricsEnabled: true,
                bytesScannedCutoffPerQuery:
                    props.bytesScannedCutoffPerQuery ?? DEFAULT_BYTES_SCANNED_CUTOFF,
                engineVersion: { selectedEngineVersion: "Athena engine version 3" },
            },
        });

        // Optional daily scan alert. It notifies and does not stop queries.
        if (props.dailyScanLimitBytes !== undefined && props.alertEmail) {
            const topic = new Topic(this, "ScanAlertTopic", { enforceSSL: true });
            topic.addSubscription(new EmailSubscription(props.alertEmail));
            NagSuppressions.addResourceSuppressions(topic, [
                {
                    id: "AwsSolutions-SNS2",
                    reason: "Alert carries only the alarm state and threshold, no customer data",
                },
            ]);
            new Alarm(this, "DailyScanAlarm", {
                alarmDescription: `Athena workgroup ${this.workgroupName} scanned more than ${props.dailyScanLimitBytes} bytes in 24 hours`,
                metric: new Metric({
                    namespace: "AWS/Athena",
                    metricName: "ProcessedBytes",
                    dimensionsMap: { WorkGroup: this.workgroupName },
                    statistic: "Sum",
                    period: Duration.days(1),
                }),
                threshold: props.dailyScanLimitBytes,
                evaluationPeriods: 1,
                comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
                treatMissingData: TreatMissingData.NOT_BREACHING,
            }).addAlarmAction(new SnsAction(topic));
        }
    }

    /**
     * Grant a query role read access to every table's data: S3 locations outside
     * the data bucket, Lake Formation data access, KMS decrypt through S3 or Glue,
     * and Glue read on the owner database of cross-account Iceberg tables.
     */
    public grantTableDataRead(id: string, role: IRole): void {
        const stack = Stack.of(this);
        const statements: PolicyStatement[] = [];

        const locations = this.tables
            .map((t) => (t.location ? parseS3Uri(t.location) : undefined))
            .filter((l): l is { bucket: string; prefix: string } => l !== undefined);
        if (locations.length) {
            const buckets = [...new Set(locations.map((l) => l.bucket))];
            statements.push(
                new PolicyStatement({
                    sid: "ExternalTableBuckets",
                    effect: Effect.ALLOW,
                    actions: ["s3:ListBucket", "s3:GetBucketLocation"],
                    resources: buckets.map((b) => `arn:aws:s3:::${b}`),
                }),
                new PolicyStatement({
                    sid: "ExternalTableObjects",
                    effect: Effect.ALLOW,
                    actions: ["s3:GetObject"],
                    resources: [
                        ...new Set(locations.map((l) => `arn:aws:s3:::${l.bucket}/${l.prefix}*`)),
                    ],
                })
            );
        }

        const crossAccount = this.crossAccountGlueResources();
        if (crossAccount.length) {
            statements.push(
                new PolicyStatement({
                    sid: "CrossAccountGlueRead",
                    effect: Effect.ALLOW,
                    actions: [
                        "glue:GetDatabase",
                        "glue:GetTable",
                        "glue:GetTables",
                        "glue:GetPartitions",
                    ],
                    resources: crossAccount,
                })
            );
        }

        statements.push(
            new PolicyStatement({
                sid: "LakeFormationDataAccess",
                effect: Effect.ALLOW,
                actions: ["lakeformation:GetDataAccess"],
                resources: ["*"],
            }),
            new PolicyStatement({
                sid: "TableDataKmsDecrypt",
                effect: Effect.ALLOW,
                actions: ["kms:Decrypt"],
                resources: ["*"],
                conditions: {
                    StringEquals: {
                        "kms:ViaService": [
                            `s3.${stack.region}.amazonaws.com`,
                            `glue.${stack.region}.amazonaws.com`,
                        ],
                    },
                },
            })
        );

        const policy = new Policy(this, id, { statements });
        policy.attachToRole(role);
        NagSuppressions.addResourceSuppressions(policy, [
            {
                id: "AwsSolutions-IAM5",
                reason: "lakeformation:GetDataAccess supports only Resource '*'. kms:Decrypt is on any key because cdk.json names no keys and keys may be in another account; it is limited by kms:ViaService to S3 and Glue in this region, and the key policy decides which keys work. S3 object grants use a prefix wildcard under each configured table location.",
                appliesTo: [
                    "Resource::*",
                    ...locations.map((l) => `Resource::arn:aws:s3:::${l.bucket}/${l.prefix}*`),
                ],
            },
        ]);
    }

    /** Grant Glue metadata read on every database in cdk.json, including cross-account owners */
    public grantCatalogRead(id: string, role: IRole): void {
        const stack = Stack.of(this);
        const local = `arn:aws:glue:${stack.region}:${stack.account}`;
        const policy = new Policy(this, id, {
            statements: [
                new PolicyStatement({
                    sid: "GlueCatalogRead",
                    effect: Effect.ALLOW,
                    actions: [
                        "glue:GetDatabase",
                        "glue:GetTable",
                        "glue:GetTables",
                        "glue:GetPartitions",
                    ],
                    resources: [
                        `${local}:catalog`,
                        ...this.databaseNames.flatMap((db) => [
                            `${local}:database/${db}`,
                            `${local}:table/${db}/*`,
                        ]),
                        ...this.crossAccountGlueResources(),
                    ],
                }),
            ],
        });
        policy.attachToRole(role);
        NagSuppressions.addResourceSuppressions(policy, [
            {
                id: "AwsSolutions-IAM5",
                reason: "Glue table wildcard is scoped to each database named in cdk.json",
                appliesTo: this.databaseNames.map((db) => ({
                    regex: `/^Resource::arn:aws:glue:.+:table\\/${db}\\/\\*$/`,
                })),
            },
        ]);
    }

    /** Glue ARNs for the owner database and table of each cross-account Iceberg table */
    private crossAccountGlueResources(): string[] {
        const region = Stack.of(this).region;
        const arns = this.tables.flatMap((t) => {
            const ref = t.glueTable;
            if (!ref?.ownerAccountId || !ref.ownerDatabase) return [];
            const owner = `arn:aws:glue:${region}:${ref.ownerAccountId}`;
            return [
                `${owner}:catalog`,
                `${owner}:database/${ref.ownerDatabase}`,
                `${owner}:table/${ref.ownerDatabase}/${ref.table}`,
            ];
        });
        return [...new Set(arns)];
    }
}
