import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchAll, fetchPrivilegeRecords } from "../lib/privilege-records.ts";
import { monthRange } from "../lib/utils.ts";

/**
 * PostgREST 흉내: 한 응답은 maxRows까지만 돌려주고,
 * events 조건은 events!inner 일 때만 기록을 빼며 그렇지 않으면 events를 null로 만든다.
 */
function fakeSupabase(rows, { maxRows = 1000, failOnRequest } = {}) {
  let requests = 0;

  return {
    from() {
      const filters = [];
      const state = { columns: "", order: null, limit: Infinity };
      const query = {
        select(columns) {
          state.columns = columns;
          return query;
        },
        eq: (column, value) => add(column, (actual) => actual === value),
        gte: (column, value) => add(column, (actual) => Date.parse(actual) >= Date.parse(value)),
        lt: (column, value) => add(column, (actual) => Date.parse(actual) < Date.parse(value)),
        gt: (column, value) => add(column, (actual) => actual > value),
        in: (column, values) => add(column, (actual) => values.includes(actual)),
        order(column) {
          state.order = column;
          return query;
        },
        limit(count) {
          state.limit = count;
          return query;
        },
        then(resolve, reject) {
          requests += 1;
          return Promise.resolve(requests === failOnRequest ? { data: null, error: new Error("db down") } : run()).then(
            resolve,
            reject,
          );
        },
      };

      function add(column, matches) {
        filters.push({ column, matches });
        return query;
      }

      function run() {
        const inner = state.columns.includes("events!inner");
        const result = [];
        for (const row of rows) {
          let events = row.events;
          let keep = true;
          for (const { column, matches } of filters) {
            const [head, field] = column.split(".");
            if (!field) keep &&= matches(row[head]);
            else if (!events || !matches(events[field])) {
              if (inner) keep = false;
              else events = null;
            }
          }
          if (keep) result.push({ ...row, events });
        }
        if (state.order) result.sort((a, b) => (a[state.order] < b[state.order] ? -1 : 1));
        return { data: result.slice(0, Math.min(state.limit, maxRows)), error: null };
      }

      return query;
    },
  };
}

const MEMBERS = ["m1", "m2", "m3"];

/** 워크스페이스 ws-a의 12월 기록 2,500건과, 합계에 섞이면 안 되는 다른 달·다른 워크스페이스 기록 */
function buildRows() {
  const rows = [];
  const add = (count, workspaceId, startAt) => {
    for (let i = 0; i < count; i += 1) {
      const n = rows.length;
      rows.push({
        // id 순서가 등록 순서와 다르도록 섞는다.
        id: String((n * 7919) % 100003).padStart(6, "0"),
        member_id: MEMBERS[n % MEMBERS.length],
        quantity: (n % 5) + 1,
        recorded_at: new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString(),
        events: { workspace_id: workspaceId, start_at: startAt },
      });
    }
  };

  add(1, "ws-a", "2026-12-01T00:00:00+00:00"); // 월의 첫 순간은 포함
  add(2498, "ws-a", "2026-12-15T10:00:00+00:00");
  add(1, "ws-a", "2026-12-31T23:59:59+00:00"); // 월의 마지막 순간은 포함
  const expected = rows.slice();

  add(1, "ws-a", "2027-01-01T00:00:00+00:00"); // 다음 달 첫 순간은 제외
  add(700, "ws-a", "2026-11-20T10:00:00+00:00");
  add(700, "ws-b", "2026-12-15T10:00:00+00:00");

  return { rows, expected };
}

function totals(records) {
  const byMember = {};
  for (const record of records) byMember[record.member_id] = (byMember[record.member_id] ?? 0) + record.quantity;
  return byMember;
}

const params = { workspaceId: "ws-a", range: monthRange("2026-12"), eventColumns: "start_at,workspace_id" };

for (const maxRows of [1000, 300]) {
  test(`1,000건을 넘어도 월 합계가 맞는다 (서버 최대 ${maxRows}행)`, async () => {
    const { rows, expected } = buildRows();
    const records = await fetchPrivilegeRecords(fakeSupabase(rows, { maxRows }), params);

    assert.equal(records.length, 2500);
    assert.equal(new Set(records.map((record) => record.id)).size, 2500);
    assert.deepEqual(totals(records), totals(expected));
    assert.equal(records[0].recorded_at, expected.at(-1).recorded_at); // 최근 등록순
  });
}

test("그룹 화면은 지정한 멤버의 이번 달 기록만 전부 합산한다", async () => {
  const { rows, expected } = buildRows();
  const records = await fetchPrivilegeRecords(fakeSupabase(rows), { ...params, memberIds: ["m1", "m2"] });
  const wanted = expected.filter((record) => record.member_id !== "m3");

  assert.ok(wanted.length > 1000);
  assert.equal(records.length, wanted.length);
  assert.deepEqual(totals(records), totals(wanted));
});

test("중간 페이지에서 실패하면 일부 합계를 돌려주지 않고 오류를 던진다", async () => {
  const { rows } = buildRows();

  await assert.rejects(fetchPrivilegeRecords(fakeSupabase(rows, { failOnRequest: 2 }), params), /db down/);
});

test("fetchAll은 결과가 없으면 빈 배열을 돌려준다", async () => {
  const supabase = fakeSupabase([]);

  assert.deepEqual(await fetchAll(() => supabase.from("group_members").select("id")), []);
});
