/**
 * Host seam: message-image attachment storage (ADR-0003).
 *
 * `ThreadManager` externalizes inline image bytes to files so they stop
 * bloating persisted thread state. How a file is written is host specific
 * (Obsidian vault API, Geode bridge, plain disk on a daemon), so core depends
 * only on this interface. The plugin passes `AttachmentWriter`; a host with no
 * storage uses `NULL_ATTACHMENT_STORE`, which leaves images inline.
 */
export interface AttachmentStore {
  /** True when attachments can be written; false means "leave images inline". */
  isDesktop(): boolean;
  /**
   * Write one image and return its store-relative path, or null if skipped or
   * every strategy failed. Must never throw into the session hot path.
   */
  write(
    threadId: string,
    messageId: string,
    index: number,
    mediaType: string,
    base64: string,
  ): Promise<string | null>;
  /**
   * Write the 160px WebP thumbnail sidecar for an image and return its
   * store-relative path, or null. Optional: hosts without it simply get no
   * thumbnails (the gallery falls back to the full image).
   */
  writeThumbnail?(threadId: string, messageId: string, index: number, base64: string): Promise<string | null>;
  /**
   * Read a previously written file back as base64, or null when unreadable.
   * Optional. A store that implements it declares that a path-backed image can
   * be recovered later, which is what lets ThreadManager drop the in-memory
   * bytes once the file is on disk. Stores without it keep bytes in memory.
   */
  readBase64?(path: string): Promise<string | null>;
  /** Remove a thread's whole attachment directory. Best effort, never throws. */
  removeThreadDir(threadId: string): Promise<void>;
}

export const NULL_ATTACHMENT_STORE: AttachmentStore = {
  isDesktop: () => false,
  write: async () => null,
  removeThreadDir: async () => undefined,
};
