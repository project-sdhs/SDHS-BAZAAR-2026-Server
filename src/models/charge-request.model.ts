/**
 * 충전 요청 상태 (034_create_charge_requests.sql 의 status CHECK 와 같아야 해요)
 *
 * - pending: 입금을 기다리는 중
 * - needs_review: 입금 확인이 필요해 관리자 확인을 기다리는 중
 * - approved: 승인돼 크레딧이 들어감
 * - rejected: 반려됨
 */
export type ChargeRequestStatus = 'pending' | 'approved' | 'rejected' | 'needs_review';
