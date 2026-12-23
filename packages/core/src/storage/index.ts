export {
  S3StorageError,
  createS3ObjectStorageAdapter,
  resolveS3ObjectStorageConfig,
  s3ObjectStorageManifest,
  s3ObjectStoragePlugin,
  validateStorageKey,
  type S3ObjectStorageConfig,
  type S3ResolvedCredentials,
} from "./s3.ts";
export {
  createLocalObjectStorageAdapter,
  isLocalObjectStorageAdapter,
  localObjectStorageManifest,
  localObjectStoragePlugin,
  resolveLocalObjectStorageConfig,
  type LocalObjectStorageAdapter,
  type LocalObjectStorageConfig,
} from "./local.ts";
