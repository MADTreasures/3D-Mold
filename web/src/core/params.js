// Mold parameters shared by the UI and the geometry kernel. All lengths in millimetres.
export const DEFAULT_PARAMS = {
  type: 'block2',          // 'block2' | 'shell' | 'open1'
  make: 'silicone',        // 'direct' | 'silicone' | 'plaster'
  wall: 8,                 // mold wall around the model (silicone / plaster / printed)
  splitAxis: 'x',          // normal of the parting plane: 'x' | 'y' (vertical seam) | 'z' (horizontal seam)
  splitPos: 0,             // -1..1, position of the seam relative to the model extent
  core: false,             // printed block molds: separate core for the inside of vessels
  parts: 2,                // printed block molds: 2, 3 or 4 parts (second seam at right angles)
  split2Pos: 0,            // -1..1, position of the second seam
  keyType: 'sphere',       // 'sphere' | 'cone' | 'pin' | 'none'
  keySize: 0,              // key diameter, 0 = automatic
  clearance: 0.2,          // fit clearance between mating printed/cast features
  pourD: 8,                // pouring channel diameter at the model
  funnelD: 0,              // funnel diameter at the outside, 0 = automatic
  pourMode: 'auto',        // 'auto' | 'manual'
  pourU: 0.5, pourV: 0.5,  // manual pour position (0..1 across the model)
  wick: false,             // candle molds: fine hole for the wick opposite the pouring side
  wickD: 2,
  ventCount: 2,
  ventD: 2,
  draft: 3,                // degrees; release taper of plaster mold halves
  fill: false,             // rigid molds: fill what a straight pull would catch on
  cavityDraft: 2,          // degrees; draft of the filled cavity
  toolWall: 2.4,           // printed wall of casting boxes
  toolFloor: 2.4,
  bands: true,             // grooves for rubber bands around rigid molds and jackets
  pry: true,
  boxShape: 'box',         // outside of the open mold: 'box' or 'round'
  volMark: true,           // casting volume in ml raised on the floor of the pour box               // notches on the seams of printed molds for prying the parts apart
  clamps: false,           // shell type: printed clamps over the closed jacket
  bolts: false,
  boltD: 4.3,
  jacketWall: 4,           // shell type: printed jacket wall
  baseThick: 3,
  neck: 'auto',            // shell type: 'auto' | 'none' | 'on'
  neckD: 0,                // 0 = automatic
  masterFused: true,
  seamFin: 'one',          // 'none' | 'one' | 'both'
  quality: 1,              // 0 draft, 1 normal, 2 fine (offset surfaces)
};

