// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Run with: npx tsx --test test/analytics.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
    Analytics,
    AnalyticsProps,
    TableDef,
    validateTables,
} from "../lib/stacks/backend/constructs/analytics";

const csvTable: TableDef = {
    name: "players",
    s3Prefix: "athena/players/",
    columns: [{ name: "player_id", type: "string" }],
};

const parquetTable: TableDef = {
    name: "store_transactions",
    format: "parquet",
    location: "s3://studio-lakehouse/commerce/store_transactions/",
    description: "One row per in-game store purchase.",
    columns: [
        { name: "transaction_id", type: "string" },
        { name: "player_id", type: "string", comment: "Buyer" },
    ],
    partitionKeys: [
        { name: "match_date", type: "date", format: "yyyy-MM-dd", range: "2024-01-01,NOW" },
        { name: "region", type: "enum", values: ["na", "eu"] },
    ],
    relationships: [{ column: "player_id", references: "players.player_id" }],
};

const icebergTable: TableDef = {
    name: "player_profiles",
    format: "iceberg",
    glueTable: {
        database: "lakehouse_link",
        table: "player_profiles",
        ownerAccountId: "111122223333",
        ownerDatabase: "lakehouse",
    },
    location: "s3://studio-lakehouse/warehouse/player_profiles/",
};

function synth(tables: TableDef[], extra: Partial<AnalyticsProps> = {}) {
    const stack = new Stack(new App(), "test");
    const analytics = new Analytics(stack, "analytics", {
        dataBucket: new Bucket(stack, "data"),
        tables,
        ...extra,
    });
    const role = new Role(stack, "role", {
        assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });
    analytics.grantTableDataRead("Access", role);
    analytics.grantCatalogRead("Catalog", role);
    return Template.fromStack(stack);
}

test("accepts csv, parquet and iceberg tables", () => {
    assert.doesNotThrow(() => validateTables([csvTable, parquetTable, icebergTable], "liveops"));
});

test("rejects invalid definitions with table and field in the message", () => {
    const cases: [TableDef, RegExp][] = [
        [{ name: "t", format: "parquet", columns: [] }, /"t": columns/],
        [{ name: "t", format: "iceberg", location: "s3://b/p/" }, /"t": glueTable: is required/],
        [{ ...icebergTable, columns: [{ name: "a", type: "string" }] }, /columns: must not be set/],
        [
            {
                ...icebergTable,
                glueTable: {
                    database: "lakehouse",
                    table: "player_profiles",
                    ownerAccountId: "111122223333",
                },
            },
            /set both ownerAccountId and ownerDatabase/,
        ],
        [
            { ...icebergTable, glueTable: { database: "liveops", table: "player_profiles" } },
            /must not be the solution's database/,
        ],
        [{ ...icebergTable, name: "other" }, /must equal glueTable.table/],
        [{ ...csvTable, s3Prefix: "data/players/" }, /s3Prefix/],
        [
            { ...csvTable, locationTemplate: "s3://b/p/${d}/" },
            /locationTemplate: requires location/,
        ],
        [{ ...parquetTable, locationTemplate: "s3://other/${d}/" }, /must start with location/],
        [
            { ...parquetTable, partitionKeys: [{ name: "d", type: "date", format: "yyyy" }] },
            /range is required/,
        ],
        [{ ...parquetTable, partitionKeys: [{ name: "r", type: "enum" }] }, /values is required/],
        [
            {
                ...parquetTable,
                relationships: [{ column: "a", references: "other_db.players.player_id" }],
            },
            /another database/,
        ],
    ];
    for (const [table, pattern] of cases) {
        assert.throws(() => validateTables([table], "liveops"), pattern, JSON.stringify(table));
    }
    assert.throws(() => validateTables([csvTable, csvTable], "liveops"), /already uses/);
});

test("keeps existing csv tables unchanged and creates parquet tables with projection", () => {
    const template = synth([csvTable, parquetTable, icebergTable]);
    template.resourceCountIs("AWS::Glue::Table", 2);
    template.hasResourceProperties("AWS::Glue::Table", {
        TableInput: Match.objectLike({
            Name: "players",
            Parameters: { "skip.header.line.count": "1", classification: "csv", delimiter: "," },
            Description: Match.absent(),
            PartitionKeys: Match.absent(),
        }),
    });
    template.hasResourceProperties("AWS::Glue::Table", {
        TableInput: Match.objectLike({
            Name: "store_transactions",
            Description: "One row per in-game store purchase.",
            Parameters: Match.objectLike({
                classification: "parquet",
                "projection.enabled": "true",
                "projection.match_date.type": "date",
                "projection.match_date.interval.unit": "DAYS",
                "projection.region.values": "na,eu",
            }),
            PartitionKeys: [
                { Name: "match_date", Type: "string" },
                { Name: "region", Type: "string" },
            ],
            StorageDescriptor: Match.objectLike({
                Location: "s3://studio-lakehouse/commerce/store_transactions/",
                Columns: [
                    { Name: "transaction_id", Type: "string" },
                    { Name: "player_id", Type: "string", Comment: "Buyer" },
                ],
            }),
        }),
    });
});

test("scopes data and catalog grants to configured locations and databases", () => {
    const template = synth([csvTable, parquetTable, icebergTable]);
    const policies = JSON.stringify(template.findResources("AWS::IAM::Policy"));
    assert.match(policies, /arn:aws:s3:::studio-lakehouse\/commerce\/store_transactions\/\*/);
    assert.match(policies, /arn:aws:s3:::studio-lakehouse\/warehouse\/player_profiles\/\*/);
    assert.match(policies, /:111122223333:table\/lakehouse\/player_profiles/);
    assert.match(policies, /:database\/lakehouse_link/);
    assert.match(policies, /kms:ViaService/);
    assert.match(policies, /lakeformation:GetDataAccess/);
});

test("cost controls: configurable cutoff and optional daily alarm", () => {
    let template = synth([csvTable]);
    template.hasResourceProperties("AWS::Athena::WorkGroup", {
        WorkGroupConfiguration: Match.objectLike({ BytesScannedCutoffPerQuery: 100_000_000 }),
    });
    template.resourceCountIs("AWS::CloudWatch::Alarm", 0);

    template = synth([csvTable], {
        bytesScannedCutoffPerQuery: 1_000_000_000,
        dailyScanLimitBytes: 50_000_000_000,
        alertEmail: "ops@example.com",
    });
    template.hasResourceProperties("AWS::Athena::WorkGroup", {
        WorkGroupConfiguration: Match.objectLike({ BytesScannedCutoffPerQuery: 1_000_000_000 }),
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        MetricName: "ProcessedBytes",
        Namespace: "AWS/Athena",
        Threshold: 50_000_000_000,
        Period: 86400,
    });
    template.hasResourceProperties("AWS::SNS::Subscription", {
        Protocol: "email",
        Endpoint: "ops@example.com",
    });

    assert.throws(
        () => synth([csvTable], { dailyScanLimitBytes: 1 }),
        /set both dailyScanLimitBytes and alertEmail/
    );
});
