import type { SupabaseClient } from "@supabase/supabase-js";

const PAGE_SIZE = 1000;

type PageQuery = {
  gt: (column: string, value: string) => PageQuery;
  order: (column: string) => PageQuery;
  limit: (count: number) => PromiseLike<{ data: unknown; error: unknown }>;
};

/**
 * Supabase는 한 번의 요청에 최대 행 수(기본 1,000)까지만 돌려주므로 빈 페이지가 나올 때까지 이어서 읽는다.
 * 마지막 id 다음부터 읽어서 읽는 도중 행이 추가되어도 중복이 없고,
 * 서버의 최대 행 수가 PAGE_SIZE보다 작게 설정되어 있어도 끝까지 읽는다.
 */
export async function fetchAll<T extends { id: string }>(buildQuery: () => unknown): Promise<T[]> {
  const rows: T[] = [];
  let lastId: string | null = null;

  for (;;) {
    let query = buildQuery() as PageQuery;
    if (lastId) query = query.gt("id", lastId);

    const { data, error } = await query.order("id").limit(PAGE_SIZE);
    if (error) throw error;

    const page = (data ?? []) as T[];
    if (page.length === 0) return rows;

    rows.push(...page);
    lastId = page[page.length - 1].id;
  }
}

/**
 * 워크스페이스에서 공연 날짜가 range 안에 있는 특전 기록을 전부 읽는다. 최근 등록순으로 돌려준다.
 * 합계를 계산하는 화면에서 쓰므로 행 수를 제한하지 않는다.
 */
export async function fetchPrivilegeRecords<T extends { id: string; recorded_at: string }>(
  supabase: SupabaseClient,
  {
    workspaceId,
    range,
    eventColumns,
    memberIds,
  }: {
    workspaceId: string;
    range: { start: string; end: string };
    eventColumns: string;
    memberIds?: string[];
  },
): Promise<T[]> {
  // events!inner 여야 워크스페이스·기간 조건에 맞지 않는 기록 자체가 빠진다.
  const columns = `id,quantity,recorded_at,member_id,members!privilege_records_member_id_fkey(name),privilege_types(name),events!inner(${eventColumns})`;

  const records = await fetchAll<T>(() => {
    const query = supabase
      .from("privilege_records")
      .select(columns)
      .eq("events.workspace_id", workspaceId)
      .gte("events.start_at", range.start)
      .lt("events.start_at", range.end);

    return memberIds ? query.in("member_id", memberIds) : query;
  });

  // 페이지를 나눠 읽을 때는 id순이므로 다시 정렬한다.
  return records.sort((a, b) => b.recorded_at.localeCompare(a.recorded_at) || a.id.localeCompare(b.id));
}
