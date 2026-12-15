import type { FastifyInstance } from "fastify";
import { localDateKey, utcBound } from "./calendar.js";
import { moexDailyRequests, type Paper } from "./moex.js";
import { writeDay } from "./positions.js";

const positions = `FROM place_positions p JOIN places m ON m.workspace_id=p.workspace_id AND m.id=p.place_id`;
const active = `WHERE p.archived_at IS NULL AND m.archived_at IS NULL AND p.moex_lost=0`;
const latest = `JOIN position_days d ON d.workspace_id=p.workspace_id AND d.position_id=p.id
  AND d.day=(SELECT MAX(day) FROM position_days WHERE workspace_id=p.workspace_id AND position_id=p.id)`;

export async function refreshMoexPrices(app: FastifyInstance, day: string, signal?: AbortSignal) {
  const papers = app.db.prepare(`SELECT p.moex_secid AS secid,p.moex_board AS board,MIN(d.day) AS firstDay
    ${positions} ${latest} ${active} GROUP BY p.moex_board,p.moex_secid ORDER BY board,secid`).all() as
    Array<Paper & { firstDay: string }>;
  const till = utcBound(day, -1).slice(0, 10);
  const requests = moexDailyRequests(app, signal);
  let written = 0;
  for (const board of new Set(papers.map((item) => item.board))) {
    let traded;
    try {
      traded = await requests.traded(board);
    } catch (error) {
      if (signal?.aborted) return;
      app.log.warn({ err: error, board }, "Could not read MOEX board");
      continue;
    }
    for (const paper of papers.filter((item) => item.board === board)) {
      if (signal?.aborted) return;
      if (!traded.has(paper.secid)) {
        app.db.prepare(`UPDATE place_positions SET moex_lost=1 WHERE (workspace_id,id) IN (
          SELECT p.workspace_id,p.id ${positions} ${active} AND p.moex_board=? AND p.moex_secid=?
        )`).run(board, paper.secid);
        continue;
      }
      if (paper.firstDay > till) continue;
      try {
        const close = await requests.closingPrice(paper, paper.firstDay, till);
        if (signal?.aborted) return;
        if (!close) continue;
        // После ответа проверяем дату, привязку и количество заново у каждого владельца.
        written += app.db.transaction(() => {
          const rows = app.db.prepare(`SELECT p.workspace_id,p.id,d.shares_e6 ${positions} ${latest} ${active}
            AND p.moex_board=? AND p.moex_secid=? AND d.day<=?`).all(board, paper.secid, close.day) as
            Array<{ workspace_id: string; id: string; shares_e6: number }>;
          for (const row of rows) {
            writeDay(app, row.workspace_id, row.id, close.day, {
              shares: row.shares_e6, price: close.price, priceDay: close.day, closed: true
            });
          }
          return rows.length;
        })();
      } catch (error) {
        if (signal?.aborted) return;
        app.log.warn({ err: error, ...paper }, "Could not refresh MOEX closing price");
      }
    }
  }
  app.log.info({ day, papers: papers.length, written }, "MOEX closing prices");
}

export function startMoexScheduler(app: FastifyInstance) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const schedule = () => {
    const now = new Date();
    const day = localDateKey(now, "Europe/Moscow");
    const morning = Date.parse(`${day}T03:05:00+03:00`);
    const elapsed = now.getTime() - morning;
    // После перезапуска догоняем обход только до 06:00 МСК. Отметка общая для всех пространств.
    if (elapsed >= 0 && now.getTime() < Date.parse(`${day}T06:00:00+03:00`)) {
      const claimed = app.db.prepare(`INSERT INTO app_meta(key,value) VALUES ('moex_last_run',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_meta.value<excluded.value`).run(day);
      if (claimed.changes) void refreshMoexPrices(app, day, controller.signal).catch((error) => {
        if (!controller.signal.aborted) app.log.warn({ err: error }, "MOEX refresh failed");
      });
    }
    timer = setTimeout(schedule, (elapsed >= 0 ? 86_400_000 : 0) - elapsed);
    timer.unref();
  };
  schedule();
  return () => { clearTimeout(timer); controller.abort(); };
}
