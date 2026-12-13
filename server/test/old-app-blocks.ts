/*
 * Экран «Аналитика» так, как его читает и сохраняет приложение без ждущих блоков: client/src/screen-blocks.ts из main
 * (dc822e6). Логика перенесена без изменений, из каталога оставлена только «Аналитика». Незнакомые блоки такое
 * приложение пропускает при чтении и не присылает при сохранении, а размер помнит только у знакомых карточек. По нему
 * серверные тесты проверяют, что старое приложение не стирает блоки, которых не знает.
 */

type BlockLayout = { shown: string[]; hidden: string[]; small?: string[] };
type BlockInfo = { id: string; fixed?: boolean; optional?: boolean; resizable?: boolean };
export type OldBlocks = { shown: BlockInfo[]; hidden: BlockInfo[]; small: string[] };

const catalog: BlockInfo[] = [
  { id: "trend", resizable: true },
  { id: "pace", optional: true, resizable: true },
  { id: "categories", resizable: true },
  { id: "top", optional: true, resizable: true },
  { id: "tags", resizable: true },
  { id: "weekdays", resizable: true },
  { id: "calendar", optional: true, resizable: true }
];

function placeAtDefault(list: BlockInfo[], block: BlockInfo) {
  const rank = catalog.indexOf(block);
  let at = 0;
  list.forEach((item, index) => { if (catalog.indexOf(item) < rank) at = index + 1; });
  return [...list.slice(0, at), block, ...list.slice(at)];
}

export function screenBlocks(saved?: BlockLayout): OldBlocks {
  const byId = new Map(catalog.map((block) => [block.id, block]));
  const taken = new Set<string>();
  const pick = (ids: string[] = []) => ids.flatMap((id) => {
    const block = byId.get(id);
    if (!block || taken.has(id)) return [];
    taken.add(id);
    return [block];
  });
  let shown = pick(saved?.shown);
  const hidden = pick(saved?.hidden).filter((block) => {
    if (!block.fixed) return true;
    shown = placeAtDefault(shown, block);
    return false;
  });
  for (const block of catalog) {
    if (taken.has(block.id)) continue;
    if (block.optional) hidden.push(block);
    else shown = placeAtDefault(shown, block);
  }
  const small = [...new Set(saved?.small ?? [])].filter((id) => byId.get(id)?.resizable);
  return { shown, hidden, small };
}

export function reorderBlocks(blocks: OldBlocks, ids: string[]): OldBlocks {
  const rank = new Map(ids.map((id, index) => [id, index]));
  const last = blocks.shown.length;
  return { ...blocks, shown: [...blocks.shown].sort((left, right) => (rank.get(left.id) ?? last) - (rank.get(right.id) ?? last)) };
}

export const toBlockLayout = (blocks: OldBlocks): BlockLayout => ({
  shown: blocks.shown.map((block) => block.id),
  hidden: blocks.hidden.map((block) => block.id),
  ...(blocks.small.length ? { small: blocks.small } : {})
});
