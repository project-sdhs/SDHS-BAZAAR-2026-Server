/**
 * SRV-34: 부스 조회 SQL — 앱 부스 목록(SRV-21) · 상세(SRV-23) · 메뉴판(SRV-32) · 백오피스 부스 관리(SRV-34)가
 * 같은 SQL 을 써요. 조회 모양이 어긋나면 앱과 관리 화면의 부스 값이 달라지기 때문이에요.
 *
 * `module` 이 아니라 상수만 있는 파일이라, 저장소를 바꿔 끼우는 테스트(vi.mock)에서도
 * SQL 을 그대로 쓸 수 있어요.
 */

/** 목록과 상세가 공유하는 부스, 반, 위치 조회. */
export const SELECT_BOOTH = `
  SELECT
    b.id,
    b.name,
    c.id AS class_id,
    c.grade AS class_grade,
    c.class_no,
    b.category,
    b.type,
    b.manual_status,
    b.ordering_paused,
    b.description,
    b.image_url,
    TIME_FORMAT(b.open_time, '%H:%i') AS open_time,
    TIME_FORMAT(b.close_time, '%H:%i') AS close_time,
    TIME_FORMAT(b.open_time, '%H:%i:%s') AS open_time_seconds,
    TIME_FORMAT(b.close_time, '%H:%i:%s') AS close_time_seconds,
    b.min_price,
    b.menu_count,
    f.id AS floor_id,
    bd.name AS building_name,
    f.level AS floor_level,
    z.name AS zone_name,
    f.label AS floor_label,
    bl.x AS location_x,
    bl.y AS location_y
  FROM booths b
  LEFT JOIN classes c
    ON c.id = b.class_id AND c.deleted_at IS NULL
  LEFT JOIN (
    SELECT booth_id, MAX(id) AS location_id
    FROM booth_locations
    WHERE deleted_at IS NULL
    GROUP BY booth_id
  ) latest_location ON latest_location.booth_id = b.id
  LEFT JOIN booth_locations bl ON bl.id = latest_location.location_id
  LEFT JOIN floors f ON f.id = bl.floor_id AND f.deleted_at IS NULL
  LEFT JOIN buildings bd ON bd.id = f.building_id AND bd.deleted_at IS NULL
  LEFT JOIN zones z ON z.id = bl.zone_id AND z.deleted_at IS NULL
`;
