/**
 * DynamoDB Local helper for *.emulator.test.ts.
 *
 * These tests prove properties that only a real conditional-write engine can prove (exactly-once claims,
 * no overshoot). A mock that throws ConditionalCheckFailed on cue proves nothing about them, so without
 * DYNAMODB_ENDPOINT the suites are skipped rather than faked.
 *   docker run -d -p 8000:8000 amazon/dynamodb-local
 *   DYNAMODB_ENDPOINT=http://localhost:8000 npx jest
 */
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, KeySchemaElement } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const ENDPOINT = process.env.DYNAMODB_ENDPOINT;

/** `describe` when DynamoDB Local is configured, `describe.skip` otherwise. */
export const describeEmulator: jest.Describe = ENDPOINT ? describe : describe.skip;

export function makeClient(): DynamoDBDocumentClient {
  const raw = new DynamoDBClient({
    endpoint: ENDPOINT,
    region: 'us-east-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  return DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
}

/** Create a table with string keys and a unique name; returns the name. */
export async function createTable(ddb: DynamoDBDocumentClient, prefix: string, hash: string, range?: string): Promise<string> {
  const name = `${prefix}-${randomUUID()}`;
  const keys: KeySchemaElement[] = [{ AttributeName: hash, KeyType: 'HASH' }];
  if (range) keys.push({ AttributeName: range, KeyType: 'RANGE' });
  await ddb.send(new CreateTableCommand({
    TableName: name,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: keys,
    AttributeDefinitions: keys.map((k) => ({ AttributeName: k.AttributeName!, AttributeType: 'S' })),
  }));
  return name;
}

export async function dropTables(ddb: DynamoDBDocumentClient, names: readonly string[]): Promise<void> {
  await Promise.all(names.map((n) => ddb.send(new DeleteTableCommand({ TableName: n })).catch(() => undefined)));
}
