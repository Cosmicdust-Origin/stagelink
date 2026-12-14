import { isMissingRate, monthRange } from "@/lib/utils";
import type { SettlementMemberSummary } from "@/lib/types";

type SupabaseLike = {
  from: (table: string) => {
    select: (columns: string) => QueryBuilder;
  };
};

type QueryResult<T> = { data: T[] | null; error: Error | null };

type QueryBuilder = PromiseLike<QueryResult<SettlementRecord | SettlementRate | GroupMemberRow>> & {
  eq: (column: string, value: string) => QueryBuilder;
  gte: (column: string, value: string) => QueryBuilder;
  lt: (column: string, value: string) => QueryBuilder;
  lte: (column: string, value: string) => QueryBuilder;
  or: (filters: string) => QueryBuilder;
  order: (column: string, options?: { ascending?: boolean }) => QueryBuilder;
  gt: (column: string, value: string) => QueryBuilder;
  limit: (count: number) => QueryBuilder;
};

const PAGE_SIZE = 1000;

/**
 * Supabase는 한 번의 요청에 최대 행 수(기본 1,000)까지만 돌려주므로 빈 페이지가 나올 때까지 이어서 읽는다.
 * 마지막 id 다음부터 읽어서 읽는 도중 행이 추가되어도 중복이나 누락이 없고,
 * 서버의 최대 행 수가 PAGE_SIZE보다 작게 설정되어 있어도 끝까지 읽는다.
 */
async function fetchAll<T extends { id: string }>(buildQuery: () => QueryBuilder): Promise<T[]> {
  const rows: T[] = [];
  let lastId: string | null = null;

  for (;;) {
    let query = buildQuery();
    if (lastId) query = query.gt("id", lastId);

    const { data, error } = await query.order("id").limit(PAGE_SIZE);
    if (error) throw error;

    const page = (data ?? []) as unknown as T[];
    if (page.length === 0) return rows;

    rows.push(...page);
    lastId = page[page.length - 1].id;
  }
}

type PrivilegeTypeRef = {
  id: string;
  name: string;
};

type EventGroupRef = {
  group_id: string;
  groups: { name: string } | { name: string }[] | null;
};

type GroupRef = {
  id: string;
  name: string;
};

type GroupMemberRow = {
  id: string;
  member_id: string;
  group_id: string;
  groups: GroupRef | GroupRef[] | null;
};

type SettlementRecord = {
  id: string;
  settled_at: string | null;
  member_id: string;
  quantity: number;
  privilege_types: PrivilegeTypeRef | PrivilegeTypeRef[] | null;
  members: { name: string } | Array<{ name: string }> | null;
  events: {
    title: string;
    start_at: string;
    group_id: string | null;
    workspace_id: string;
    groups: { name: string } | { name: string }[] | null;
    event_groups: EventGroupRef[] | null;
  } | Array<{
    title: string;
    start_at: string;
    group_id: string | null;
    workspace_id: string;
    groups: { name: string } | { name: string }[] | null;
    event_groups: EventGroupRef[] | null;
  }> | null;
};

type SettlementRate = {
  id: string;
  member_id: string;
  privilege_type_id: string;
  unit_price: number | string | null; // 멤버별 장당 정산액 (절대값)
};

export async function getSettlementSummary(
  supabase: SupabaseLike,
  month: string,
  workspaceId?: string,
): Promise<SettlementMemberSummary[]> {
  const { start, end } = monthRange(month);

  // 월 필터는 서버에서 건다. events!inner 여야 조건에 맞지 않는 기록 자체가 빠진다.
  const records = await fetchAll<SettlementRecord>(() => {
    const query = supabase
      .from("privilege_records")
      .select(
        "id,settled_at,member_id,quantity,privilege_types(id,name),members!privilege_records_member_id_fkey(name),events!inner(title,start_at,group_id,workspace_id,groups(name),event_groups(group_id,groups(name)))",
      )
      .gte("events.start_at", start)
      .lt("events.start_at", end);

    return workspaceId ? query.eq("events.workspace_id", workspaceId) : query;
  });

  // 내역은 공연 날짜순으로 보여준다 (페이지를 나눠 읽을 때는 id순이다).
  const startedAt = (record: SettlementRecord) =>
    (Array.isArray(record.events) ? record.events[0] : record.events)?.start_at ?? "";
  records.sort((a, b) => startedAt(a).localeCompare(startedAt(b)) || a.id.localeCompare(b.id));

  const groupMemberRows = await fetchAll<GroupMemberRow>(() => {
    const query = supabase
      .from("group_members")
      .select("id,member_id,group_id,groups!inner(id,name,workspace_id)");

    return workspaceId ? query.eq("groups.workspace_id", workspaceId) : query;
  });

  const memberGroups = new Map<string, GroupRef[]>();
  for (const row of groupMemberRows) {
    const group = Array.isArray(row.groups) ? row.groups[0] : row.groups;
    if (!group) continue;

    const list = memberGroups.get(row.member_id) ?? [];
    list.push({ id: row.group_id, name: group.name });
    memberGroups.set(row.member_id, list);
  }

  // 멤버별 장당 정산액 조회 (시간 필터 없음 — 현재 단가 기준)
  const rates = await fetchAll<SettlementRate>(() => {
    const query = supabase.from("settlement_rates").select("id,member_id,privilege_type_id,unit_price");

    return workspaceId ? query.eq("workspace_id", workspaceId) : query;
  });

  const grouped = new Map<string, SettlementMemberSummary>();

  for (const record of records) {
    const privilege = Array.isArray(record.privilege_types)
      ? record.privilege_types[0]
      : record.privilege_types;
    const profile = Array.isArray(record.members) ? record.members[0] : record.members;
    const event = Array.isArray(record.events) ? record.events[0] : record.events;
    const eventGroups = Array.isArray(event?.event_groups) ? event.event_groups : event?.event_groups ? [event.event_groups] : [];
    const memberGroupList = memberGroups.get(record.member_id) ?? [];
    const matchedMemberGroup = memberGroupList.find((memberGroup) =>
      eventGroups.some((eventGroup) => eventGroup.group_id === memberGroup.id),
    );
    const fallbackEventGroup = eventGroups[0];
    const fallbackEventGroupName = Array.isArray(fallbackEventGroup?.groups)
      ? fallbackEventGroup?.groups[0]?.name
      : fallbackEventGroup?.groups?.name;
    const fallbackLegacyGroup = Array.isArray(event?.groups) ? event?.groups[0] : event?.groups;
    const groupId = matchedMemberGroup?.id ?? fallbackEventGroup?.group_id ?? event?.group_id ?? memberGroupList[0]?.id ?? null;
    const groupName = matchedMemberGroup?.name ?? fallbackEventGroupName ?? fallbackLegacyGroup?.name ?? memberGroupList[0]?.name ?? "-";

    // 해당 멤버+특전 유형의 장당 정산액 조회
    const rateEntry = rates.find(
      (c) => c.member_id === record.member_id && c.privilege_type_id === privilege?.id && c.unit_price != null,
    );

    const qty = Number(record.quantity ?? 0);
    const unitPrice = rateEntry?.unit_price == null ? null : Number(rateEntry.unit_price);
    const amount = unitPrice === null ? 0 : qty * unitPrice;

    const summaryKey = `${record.member_id}:${groupId ?? "none"}`;

    if (!grouped.has(summaryKey)) {
      grouped.set(summaryKey, {
        member_id: record.member_id,
        group_id: groupId,
        member_name: profile?.name ?? "Unknown",
        group_name: groupName,
        breakdown: [],
        total: 0,
        paid: 0,
        unpaid: 0,
        missing_rate_count: 0,
      });
    }

    const summary = grouped.get(summaryKey)!;
    summary.breakdown.push({
      record_id: record.id,
      privilege_type: privilege?.name ?? "Unknown",
      event_name: event?.title ?? "-",
      event_date: event?.start_at?.slice(0, 10) ?? "-",
      quantity: qty,
      unit_price: unitPrice,
      amount,
      settled_at: record.settled_at ?? null,
    });
    if (isMissingRate({ unit_price: unitPrice, quantity: qty })) {
      summary.missing_rate_count += 1;
    }
    summary.total += amount;
    if (record.settled_at) {
      summary.paid += amount;
    } else {
      summary.unpaid += amount;
    }
  }

  return [...grouped.values()].sort(
    (a, b) => a.group_name.localeCompare(b.group_name, "ko") || a.member_name.localeCompare(b.member_name, "ko"),
  );
}
