import type { Attachment } from 'src/attachment/types';
import { DATABASES } from 'src/config';
import { createDatabaseStore } from 'src/lib/database';
import type { DeckSession } from 'src/session/types';

export type ComposerDraft = { text: string; attachments: Attachment[]; quote?: string };
const drafts = createDatabaseStore<ComposerDraft>(DATABASES.drafts);

export const draftsStore = createStore({ keys: new Set<string>() });

const setDraftKey = (key: string, present: boolean) => {
  if (draftsStore.keys.has(key) === present) return;
  const keys = new Set(draftsStore.keys);
  if (present) keys.add(key);
  else keys.delete(key);
  draftsStore({ keys });
};

let loaded = false;
export const loadDraftKeys = () => {
  if (loaded) return;
  loaded = true;
  drafts
    .getAllKeys()
    .then((allKeys) => {
      const keys = new Set(draftsStore.keys);
      for (const key of allKeys) {
        if (typeof key === 'string') keys.add(key);
      }
      draftsStore({ keys });
    })
    .catch((error) => {
      loaded = false;
      console.error(error);
    });
};

const hasDraftContent = (draft: ComposerDraft) => Boolean(draft.text || draft.attachments.length || draft.quote);

export const draftKey = (session: DeckSession) =>
  session.pendingCreation ? JSON.stringify(['pending-session', session.agent, session.cwd]) : session.sessionId;

export const readDraft = drafts.get;
export const saveDraft = async (key: string, draft: ComposerDraft) => {
  const present = hasDraftContent(draft);
  if (present) await drafts.set(key, draft);
  else await drafts.delete(key);
  setDraftKey(key, present);
};
export const restoreDraft = async (key: string, draft: ComposerDraft) => {
  const result = (await drafts.update(key, (existing) => existing ?? draft)) as ComposerDraft;
  setDraftKey(key, hasDraftContent(result));
  return result;
};
/** Adds attachments shared from other apps to whatever is already drafted. */
export const appendDraftAttachments = async (key: string, attachments: Attachment[]) => {
  const result = await drafts.update(key, (existing) => ({
    text: '',
    ...existing,
    attachments: [...(existing?.attachments ?? []), ...attachments],
  }));
  if (result) setDraftKey(key, hasDraftContent(result));
  return result;
};
/** Replaces the quote of whatever is already drafted, e.g. text sent here from another session. */
export const setDraftQuote = async (key: string, quote: string) => {
  const result = await drafts.update(key, (existing) => ({ text: '', attachments: [], ...existing, quote }));
  if (result) setDraftKey(key, hasDraftContent(result));
  return result;
};
export const removeDraft = async (key: string) => {
  await drafts.delete(key);
  setDraftKey(key, false);
};
export const clearDrafts = async () => {
  await drafts.clear();
  if (draftsStore.keys.size) draftsStore({ keys: new Set() });
};
