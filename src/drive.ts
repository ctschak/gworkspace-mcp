/**
 * The only Drive access this server has.
 *
 * The `drive.file` scope reaches exclusively files created by this OAuth
 * client. It cannot list, read or modify anything else in the user's Drive, so
 * it is no help at all for opening an existing spreadsheet — but it is the
 * right grant for disposing of files the server created itself, which is what
 * the live test suite needs.
 */

import { getAuthClient } from './auth.js';
import { googleMessage } from './client.js';

const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';

export class DriveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = 'DriveError';
  }
}

/**
 * Permanently delete a file this client created. Fails loudly: a silent failure
 * here would quietly accumulate scratch files nobody knows to clean up.
 */
export async function deleteOwnFile(fileId: string, account?: string): Promise<void> {
  const { client } = await getAuthClient(account);
  try {
    await client.request({ url: `${DRIVE_FILES}/${fileId}`, method: 'DELETE' });
  } catch (error) {
    const status = (error as { status?: number })?.status;
    const detail = googleMessage(error);

    // Google's own message is the useful part and must not be paraphrased away.
    // A 403 here has two very different causes, and saying the wrong one sends
    // the reader hunting in the wrong place.
    if (/has not been used in project|accessNotConfigured/i.test(detail)) {
      throw new DriveError(
        `deleting ${fileId} failed — the Drive API is not enabled for this OAuth client's project. ` +
          `Enable it, wait a minute, and retry. Google said: ${detail}`,
        { cause: error },
      );
    }
    if (status === 404 || status === 403) {
      throw new DriveError(
        `cannot delete ${fileId}: the drive.file scope reaches only files this OAuth client created, ` +
          `and this is not one of them (or it is already gone). Files made before that scope was ` +
          `granted must be deleted by hand. Google said: ${detail}`,
        { cause: error },
      );
    }
    throw new DriveError(`deleting ${fileId} failed: ${detail}`, { cause: error });
  }
}
