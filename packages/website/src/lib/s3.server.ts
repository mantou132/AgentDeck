import { createHash, createHmac } from 'node:crypto';

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
}

export function getS3Config(): S3Config | null {
  const accessKey = process.env.SHARE_S3_ACCESS_KEY;
  const secretKey = process.env.SHARE_S3_SECRET_KEY;
  if (!accessKey || !secretKey) return null;
  return {
    endpoint: (process.env.SHARE_S3_ENDPOINT || 'https://s3.xianqiao.wang').replace(/\/+$/, ''),
    bucket: process.env.SHARE_S3_BUCKET || 'agentdeck-shares',
    region: process.env.SHARE_S3_REGION || 'us-east-1',
    accessKey,
    secretKey,
  };
}

export function getPublicShareBaseUrl(): string {
  const endpoint = (process.env.SHARE_S3_ENDPOINT || 'https://s3.xianqiao.wang').replace(/\/+$/, '');
  const bucket = process.env.SHARE_S3_BUCKET || 'agentdeck-shares';
  return `${endpoint}/${bucket}`;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Generates an S3 SigV4 presigned URL (path-style, UNSIGNED-PAYLOAD).
 */
export function signS3Url(
  config: S3Config,
  key: string,
  method: 'GET' | 'PUT' | 'DELETE' = 'PUT',
  expiresSeconds = 300,
): string {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const url = new URL(`${config.endpoint}/${config.bucket}/${key}`);
  const host = url.host;
  const canonicalUri = url.pathname
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');

  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${config.accessKey}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  queryParams.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, 'host', 'UNSIGNED-PAYLOAD'].join(
    '\n',
  );

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${config.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Generates an S3 SigV4 presigned PUT URL (path-style, UNSIGNED-PAYLOAD).
 */
export function signS3PutUrl(config: S3Config, key: string, expiresSeconds = 300): string {
  return signS3Url(config, key, 'PUT', expiresSeconds);
}
