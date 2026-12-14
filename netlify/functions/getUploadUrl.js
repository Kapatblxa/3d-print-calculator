const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { randomUUID } = require('crypto');

const MAX_SIZE = 10 * 1024 * 1024; // 10 MB
const URL_TTL_SECONDS = 300;

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { message: 'Method not allowed.' });

  const {
    R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_BUCKET,
    R2_PUBLIC_URL,
  } = process.env;

  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET || !R2_PUBLIC_URL) {
    console.error('getUploadUrl: missing R2_* environment variables');
    return json(500, { message: 'Upload is not configured.' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { message: 'Invalid request.' });
  }

  const name = String(body.filename || '');
  const size = Number(body.size);

  const extMatch = name.match(/\.(stl|step|stp)$/i);
  if (!extMatch) return json(400, { message: 'Only .stl, .step or .stp files are allowed.' });
  if (!Number.isFinite(size) || size <= 0) return json(400, { message: 'Invalid file size.' });
  if (size > MAX_SIZE) return json(400, { message: 'File is larger than 10 MB.' });

  const day = new Date().toISOString().slice(0, 10);
  const key = `uploads/${day}/${randomUUID()}.${extMatch[1].toLowerCase()}`;

  const s3 = new S3Client({
    region: 'auto',
    endpoint: process.env.R2_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });

  try {
    const uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        ContentType: 'application/octet-stream',
        ContentLength: size,
      }),
      { expiresIn: URL_TTL_SECONDS, signableHeaders: new Set(['content-type', 'content-length']) }
    );
    return json(200, {
      uploadUrl,
      fileUrl: `${R2_PUBLIC_URL.replace(/\/+$/, '')}/${key}`,
      key,
    });
  } catch (err) {
    console.error('getUploadUrl error:', err);
    return json(500, { message: 'Could not create upload URL.' });
  }
};
