import { Mutex } from "~/lib/repository"

/**
 * Serializes mutations across the core JSON stores. The lock re-enters through
 * the current async call chain, so a cascade can still use each store's public
 * atomic mutation helpers without deadlocking itself.
 */
export const configurationMutex = new Mutex()

export function withConfigurationTransaction<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return configurationMutex.runExclusive(operation)
}
