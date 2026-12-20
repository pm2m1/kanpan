// Warm waypoints: publicly listed places to get out of the cold.
//
// Source: Delhi Urban Shelter Improvement Board (DUSIB), occupancy report of
// permanent night shelters, https://www.delhishelterboard.in/occupancy-report/
// ("Report Last Updated on Sun, 20 Dec, 2026"), read 2026-12-20.
// DUSIB control room (toll-free): 14461.
//
// What the source gives: shelter code, location text, cluster.
// What it does NOT give, and Kanpan therefore does not show:
//   * coordinates  → no distance estimate; the map link is a text search
//   * opening hours → "not published in the source"
//   * live availability → the occupancy figures change nightly; Kanpan does
//     not copy them. Check with the shelter or the control room.
// `zoneHint` is Kanpan's own reading of the locality name, not DUSIB's, and
// is null where the locality is outside the demonstration zones or unclear.
//
// Night shelters are primarily for people without a home. Whether a
// delivery rider may step in to warm up is not stated by the source;
// the UI says so.
(function () {
  'use strict';

  const SOURCE = Object.freeze({
    name: 'Delhi Urban Shelter Improvement Board (DUSIB), occupancy report',
    url: 'https://www.delhishelterboard.in/occupancy-report/',
    reportUpdated: '2026-12-20',
    verifiedOn: '2026-12-20',
    helpline: '14461'
  });

  const raw = [
    ['NS-001', 'Delhi Gate (ground floor: shelter for persons with disabilities)', 'Cluster-1', 'dl-old'],
    ['NS-002', 'Katra Maula Bux, Roshanara Road', 'Cluster-4', 'dl-old'],
    ['NS-003', 'Kabool Nagar, Shahdara', 'Cluster-10', 'dl-east'],
    ['NS-004', 'Sarai Pipal Thala, 1st floor, Adarsh Nagar', 'Cluster-16', null],
    ['NS-005', 'Shahzada Bagh', 'Cluster-4', null],
    ['NS-006', 'S.P. Mukharjee Market', 'Cluster-4', 'dl-old'],
    ['NS-007', 'Lahori Gate', 'Cluster-10', 'dl-old'],
    ['NS-008', 'Raja Garden-08', 'Cluster-7', 'dl-west'],
    ['NS-009', 'R-Block, Mangolpuri', 'Cluster-16', null],
    ['NS-010', 'Nizamuddin Basti, near Hazrat Nizamuddin Dargah (first floor)', 'Cluster-13', null],
    ['NS-011', 'Fatehpuri, Old Delhi Railway Station', 'Cluster-10', 'dl-old'],
    ['NS-013', 'Property No. 10615, Jhandewalan Road', 'Cluster-3', 'dl-central'],
    ['NS-014', 'Property No. 10788-89, Jhandewalan Road', 'Cluster-3', 'dl-central'],
    ['NS-015', 'Property No. 6108, Gali Ravi Dass', 'Cluster-3', null],
    ['NS-016', 'Gali Tel Mill, Nabi Karim', 'Cluster-3', 'dl-central'],
    ['NS-018', 'Community Hall, Regharpura, Karol Bagh (shelter for women)', 'Cluster-4', 'dl-central'],
    ['NS-020', 'Kabir Basti, Malka Ganj', 'Cluster-5', null],
    ['NS-021', 'First-floor community hall, Sarai Phoosh', 'Cluster-5', null],
    ['NS-022', 'Phool Mandi Building, Mori Gate', 'Cluster-5', 'dl-old'],
    ['NS-023', '759/1 Chabi Ganj Community Centre', 'Cluster-5', 'dl-old']
  ];

  const WAYPOINTS = Object.freeze(raw.map(([code, location, cluster, zoneHint]) => Object.freeze({
    id: code.toLowerCase(), code, kind: 'night_shelter', name: `DUSIB night shelter ${code}`, location, cluster,
    zoneHint, zoneHintSource: zoneHint ? 'kanpan_inferred_from_locality_name' : null,
    coordinates: null, openingHours: null, availability: null,
    sourceUrl: SOURCE.url, verifiedOn: SOURCE.verifiedOn, fictional: false
  })));

  const STALE_AFTER_DAYS = 45;

  function forZone(zoneId, { now = Date.now(), list = WAYPOINTS } = {}) {
    const ageDays = (now - Date.parse(SOURCE.verifiedOn + 'T00:00:00Z')) / 86400000;
    const stale = ageDays > STALE_AFTER_DAYS;
    const inZone = list.filter(w => w.zoneHint === zoneId);
    return {
      zone: zoneId, items: inZone, others: list.length - inZone.length, stale, ageDays: Math.floor(ageDays), source: SOURCE,
      limits: ['No coordinates in the source, so no distances.', 'Opening hours and space are not published here; call 14461 or ask at the shelter.', 'Night shelters are mainly for people without a home.']
    };
  }

  // Optional, explicit external link: a text search (no location is sent by Kanpan).
  const mapLink = w => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(`${w.location}, Delhi night shelter`);

  const api = { SOURCE, WAYPOINTS, STALE_AFTER_DAYS, forZone, mapLink };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanWaypoints = api;
})();
