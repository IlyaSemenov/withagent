import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** A directory with the files that an adapter creates for one process. */
export interface TemporaryDirectory {
  path: string
  /** Removes the directory; can be called again. */
  remove(): Promise<void>
}

/** Creates a temporary directory and fills it; tries to remove it when that fails. */
export async function createTemporaryDirectory(
  name: string,
  fill: (path: string) => Promise<void>,
): Promise<TemporaryDirectory> {
  const path = await mkdtemp(join(tmpdir(), `${name}-`))
  const remove = () => rm(path, { recursive: true, force: true })
  try {
    await fill(path)
  } catch (error) {
    await remove().catch(() => {})
    throw error
  }
  return { path, remove }
}
