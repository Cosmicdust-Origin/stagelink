import { clsx, type ClassValue } from "clsx";
import { format } from "date-fns";
import { ko } from "date-fns/locale";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDate(value: string | Date, pattern = "yyyy.MM.dd HH:mm") {
  return format(new Date(value), pattern, { locale: ko });
}

export function monthRange(month: string) {
  const start = new Date(`${month}-01T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** 수량이 있는데 장당 정산액이 없어 금액을 계산할 수 없는 내역. 0원으로 설정한 단가는 해당하지 않는다. */
export function isMissingRate(line: { unit_price: number | null; quantity: number }) {
  return line.unit_price === null && line.quantity > 0;
}

export function formatCurrency(value: number) {
  return new Intl.NumberFormat("ko-KR", {
    style: "currency",
    currency: "KRW",
    maximumFractionDigits: 0,
  }).format(value);
}
