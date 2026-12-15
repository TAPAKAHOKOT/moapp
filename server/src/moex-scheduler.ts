import { setTimeout as pause } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { localDateKey } from "./calendar.js";
import { moexClosingPrice, type Paper } from "./moex.js";
import { writeDay } from "./positions.js";

const positions = `FROM place_positions p JOIN places m ON m.workspace_id=p.workspace_id AND m.id=p.place_id`;
const active = `WHERE p.archived_at IS NULL AND m.archived_at IS NULL AND p.moex_lost=0`;

// У ISS бывают торги в календарный выходной и праздники в будни. Берём только строку этого дня.
export async function refreshMoexPrices(app: FastifyInstance, day: string, signal?: AbortSignal) {
  const papers = app.db.prepare(`SELECT DISTINCT p.moex_secid AS secid,p.moex_board AS board ${positions} ${active}
    ORDER BY board,secid`).all() as Paper[];
  let written = 0;
  for (const [index, paper] of papers.entries()) {
    if (index) await pause(1_000, undefined, { signal });
    if (signal?.aborted) return;
    try {
      const price = await moexClosingPrice(app, paper, day);
      if (!price || signal?.aborted) continue;
      // За время запроса могли убрать кошелёк или изменить количество.
      written += app.db.transaction(() => {
        const rows = app.db.prepare(`SELECT p.workspace_id,p.id,d.shares_e6 ${positions}
          JOIN position_days d ON d.workspace_id=p.workspace_id AND d.position_id=p.id
          ${active}
          AND p.moex_board=? AND p.moex_secid=? AND d.day=(SELECT MAX(day) FROM position_days
            WHERE workspace_id=p.workspace_id AND position_id=p.id) AND d.day<=?`).all(paper.board, paper.secid, day) as
          Array<{ workspace_id: string; id: string; shares_e6: number }>;
        for (const row of rows) {
          writeDay(app, row.workspace_id, row.id, day, { shares: row.shares_e6, price, priceDay: day, closed: true });
        }
        return rows.length;
      })();
    } catch (error) {
      app.log.warn({ err: error, ...paper }, "Could not refresh MOEX closing price");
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
    const close = Date.parse(`${day}T19:15:00+03:00`);
    if (now.getTime() >= close) {
      void refreshMoexPrices(app, day, controller.signal).catch((error) => {
        if (!controller.signal.aborted) app.log.warn({ err: error }, "MOEX refresh failed");
      });
    }
    timer = setTimeout(schedule, close + (now.getTime() >= close ? 86_400_000 : 0) - now.getTime());
    timer.unref();
  };
  schedule();
  return () => { clearTimeout(timer); controller.abort(); };
}
