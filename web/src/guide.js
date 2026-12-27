// Step-by-step guides, material notes and troubleshooting. Plain data: the UI renders it.

const DE = {
  title: 'Anleitung',
  steps: 'Schritt für Schritt',
  print: 'Drucken',
  materials: 'Material',
  trouble: 'Wenn etwas nicht klappt',
  printTips: [
    'PLA oder PETG, Schichthöhe 0,2 mm, 3 Wandlinien, 15–20 % Füllung. Für Teile, die flüssiges Silikon halten: 4 Wandlinien.',
    'Die Ansicht „Druckteile" zeigt jedes Teil so, wie es ohne Stützen gedruckt wird. Mit „Druckfertig ausrichten" liegen die Teile im Export bereits richtig.',
    'Sichtbare Schichtlinien bilden sich im Guss ab. Flächen, die später zu sehen sind, schleifen oder mit Füller glätten.',
  ],
  flows: {
    block2_direct: [
      'Alle Formteile drucken.',
      'Trennmittel dünn auftragen (Trennspray, Trennwachs; für Gips Schmierseife).',
      'Teile an den Passungen zusammensetzen und mit Gummibändern in den Nuten oder mit Schrauben schließen.',
      'Langsam in dünnem Strahl durch den Einguss gießen, bis das Material in den Entlüftungen steht.',
      'Aushärten lassen. Zeiten des Herstellers einhalten.',
      'Bänder lösen. Sitzt die Form fest, einen flachen Schraubendreher in eine Hebelkerbe an der Naht stecken und leicht drehen. Die Teile gerade abziehen, bei mehr als zwei Teilen jedes Teil nach außen.',
      'Anguss und Entlüftungsstege abtrennen, Naht versäubern.',
    ],
    block2_cast: [
      'Beide Gießkästen drucken. In jedem steht eine Hälfte des Modells.',
      'Kästen auf eine ebene Fläche stellen. Für Gips die Innenflächen mit Schmierseife oder Vaseline einstreichen.',
      '{mat} nach Herstellerangabe anmischen. Die Menge steht unter „Export".',
      'Langsam in die tiefste Ecke gießen und das Material von selbst steigen lassen. Kasten leicht klopfen, damit Blasen aufsteigen.',
      'Aushärten lassen, dann die Hälften aus den Kästen nehmen.',
      'Hälften an den Passungen zusammensetzen und mit Gummibändern zusammenhalten.',
      'Durch den Einguss gießen, aushärten lassen, Form öffnen.',
    ],
    shell: [
      'Mantelhälften und Bodenplatte drucken. Mit „Fest auf Platte" steht das Urmodell fest auf der Platte.',
      'Urmodell glätten, falls Schichtlinien stören. Trennmittel ist bei Silikon auf PLA meist nicht nötig.',
      'Mantelhälften zwischen die Führungen der Bodenplatte stellen und mit Gummibändern oder den gedruckten Klammern schließen.',
      'Die Fuge zur Bodenplatte außen mit Knete oder Heißkleber abdichten.',
      'Silikon durch die Öffnung oben einfüllen, bis es in den Entlüftungen steht. Die Menge steht unter „Export".',
      'Nach dem Aushärten die Mantelhälften seitlich abziehen. Die Silikonhaut am Trennschlitz öffnen und das Urmodell herausnehmen.',
      'Zum Gießen die Haut wieder in den Mantel legen, die Form umdrehen und durch die Öffnung füllen.',
    ],
    open1_direct: [
      'Form drucken.',
      'Trennmittel dünn auftragen.',
      'Form mit der Öffnung nach oben stellen und füllen.',
      'Aushärten lassen und das Teil herausdrücken. Sitzt es fest: „Hinterschnitte auffüllen" einschalten oder eine Silikonform wählen.',
    ],
    open1_cast: [
      'Gießkasten drucken. Das Modell steht darin auf dem Boden.',
      '{mat} anmischen und langsam einfüllen, bis das Modell überdeckt ist. Die Menge steht unter „Export".',
      'Aushärten lassen, dann die Form aus dem Kasten nehmen.',
      'Form umdrehen, mit der Öffnung nach oben stellen und füllen.',
    ],
  },
  wick: 'Kerzen: Docht durch den Dochtkanal ziehen, außen verknoten oder mit Knete abdichten und oben an einem Stäbchen mittig halten. Wachs nicht heißer als nötig gießen.',
  shellCandle: 'Kerzen in der Hüllform: Die Silikonhaut am Boden der umgedrehten Form – unter der Öffnung, durch die das Silikon in den Mantel gegossen wurde – mit einer dicken Nadel durchstechen, den Docht hindurchziehen und außen verknoten. Das Loch schließt sich um den Docht von selbst.',
  copies: 'Mehrfachform: Jede Kopie hat ihren eigenen Einguss. Reihum in kleinen Mengen füllen, damit alle gleichzeitig steigen.',
  core: 'Kern: Den Kern vor dem Schließen dünn mit Trennmittel einstreichen und durch die Öffnung in der Formwand stecken. Nach dem Aushärten zuerst die Hälften abziehen, dann den Kern gerade herausziehen. Am leichtesten gießt es sich mit der Öffnung des Gefäßes nach unten: Dann liegt der breite Boden oben am Einguss.',
  materialList: [
    ['Silikon', 'Shore A 10–20 für starke Hinterschnitte und feine Teile, Shore A 25–30 als Allrounder. Platinvernetzendes Silikon härtet an Schwefel, Latex und frischem UV-Harz nicht aus: Urmodelle aus Harz gut waschen und nachhärten.'],
    ['Gips', 'Formgips nach Herstellerangabe anrühren, in das Wasser streuen, nicht umgekehrt. Gipsformen vor dem ersten Guss vollständig trocknen lassen.'],
    ['Gießharz', 'Polyurethan härtet schnell und eignet sich für Serien. Epoxid wird bei dicken Güssen heiß: in Schichten gießen.'],
    ['Gießton', 'Schwindmaß unter „Modell" einstellen (Gießton etwa 13 %, Porzellan etwa 12 %). Die Form wird entsprechend größer.'],
    ['Wachs, Seife, Beton', 'Laufen gut in Silikonformen. Beton löst sich aus Silikon ohne Trennmittel.'],
    ['Lebensmittel', 'Nur lebensmittelechtes Silikon verwenden. Gedruckte Teile nicht direkt mit Lebensmitteln in Berührung bringen.'],
  ],
  troubleList: [
    ['Luftblasen im Guss', 'Langsamer und in dünnem Strahl gießen, die Form klopfen, mehr Entlüftungen setzen. Das Modell so drehen, dass keine Spitze nach oben ohne Entlüftung bleibt.'],
    ['Material läuft aus', 'Hälften mit Gummibändern fester schließen, Fugen außen mit Knete abdichten, „Spiel" verkleinern.'],
    ['Silikon bleibt klebrig', 'Mischverhältnis genau wiegen, gründlich rühren, Raumtemperatur beachten. Bei Platin-Silikon das Urmodell auf hemmende Stoffe prüfen.'],
    ['Das Teil sitzt fest', 'Rote Flächen zeigen Hinterschnitte. Naht verschieben, mehr Formteile wählen, „Hinterschnitte auffüllen" einschalten oder weicheres Silikon nehmen.'],
    ['Passungen zu stramm oder zu locker', '„Spiel" unter „Details" anpassen: größer für stramme, kleiner für lockere Passungen.'],
    ['Der Einguss ist zu eng', 'Durchmesser des Eingusses vergrößern oder das Modell so drehen, dass oben eine breitere Stelle liegt.'],
    ['Gipshälfte bricht beim Entformen', 'Wand dicker wählen und die Entformungsschräge der Gießkästen erhöhen.'],
  ],
};

const EN = {
  title: 'Guide',
  steps: 'Step by step',
  print: 'Printing',
  materials: 'Materials',
  trouble: 'When something goes wrong',
  printTips: [
    'PLA or PETG, layer height 0.2 mm, 3 perimeters, 15–20 % infill. For parts that hold liquid silicone: 4 perimeters.',
    'The "Print parts" view shows every part the way it prints without supports. With "Orient for printing" the exported parts already lie correctly.',
    'Visible layer lines show up in the casting. Sand faces that will be seen later, or smooth them with filler.',
  ],
  flows: {
    block2_direct: [
      'Print all mold parts.',
      'Apply a thin coat of release agent (release spray or wax; soft soap for plaster).',
      'Join the parts at the keys and close them with rubber bands in the grooves or with bolts.',
      'Pour slowly in a thin stream through the pouring channel until the material shows in the vents.',
      'Let it cure. Keep to the times of the manufacturer.',
      'Take the bands off. If the mold sticks, put a flat screwdriver into a pry notch on the seam and twist gently. Pull the parts off straight, with more than two parts each part outwards.',
      'Cut off the sprue and the vent stems and clean up the seam.',
    ],
    block2_cast: [
      'Print both casting boxes. Each holds one half of the model.',
      'Stand the boxes on a level surface. For plaster, coat the inside with soft soap or petroleum jelly.',
      'Mix the {mat} as the manufacturer says. The amount is listed under "Export".',
      'Pour slowly into the lowest corner and let the material rise by itself. Tap the box so that bubbles rise.',
      'Let it cure, then take the halves out of the boxes.',
      'Join the halves at the keys and hold them together with rubber bands.',
      'Pour through the channel, let it cure, open the mold.',
    ],
    shell: [
      'Print the jacket halves and the base plate. With "Fixed to plate" the master stands firmly on the plate.',
      'Smooth the master if layer lines bother you. Silicone on PLA usually needs no release agent.',
      'Stand the jacket halves between the guides of the base plate and close them with rubber bands or the printed clamps.',
      'Seal the joint to the base plate on the outside with modelling clay or hot glue.',
      'Pour silicone through the opening on top until it stands in the vents. The amount is listed under "Export".',
      'After curing pull the jacket halves off sideways. Open the silicone skin at the parting slit and take the master out.',
      'For casting put the skin back into the jacket, turn the mold over and fill it through the opening.',
    ],
    open1_direct: [
      'Print the mold.',
      'Apply a thin coat of release agent.',
      'Stand the mold with its opening up and fill it.',
      'Let it cure and push the piece out. If it is stuck: switch on "Fill undercuts" or choose a silicone mold.',
    ],
    open1_cast: [
      'Print the casting box. The model stands on its floor.',
      'Mix the {mat} and pour slowly until the model is covered. The amount is listed under "Export".',
      'Let it cure, then take the mold out of the box.',
      'Turn the mold over, stand it with its opening up and fill it.',
    ],
  },
  wick: 'Candles: thread the wick through the wick channel, knot it outside or seal it with clay and hold it centred on a stick above. Do not pour the wax hotter than needed.',
  shellCandle: 'Candles in the shell mold: pierce the silicone skin at the bottom of the mold turned upside down - below the opening through which the silicone was poured into the jacket - with a thick needle, pull the wick through and knot it outside. The hole closes around the wick by itself.',
  copies: 'Multiple copies: every copy has its own pouring channel. Fill them in turn in small amounts so that all rise together.',
  core: 'Core: coat the core thinly with release agent before closing and push it through the opening in the mold wall. After curing pull the halves off first, then pull the core straight out. Pouring is easiest with the opening of the vessel facing down: the broad base is then on top at the pouring channel.',
  materialList: [
    ['Silicone', 'Shore A 10–20 for strong undercuts and delicate parts, Shore A 25–30 as an all-rounder. Platinum-cure silicone does not cure on sulphur, latex or fresh UV resin: wash and post-cure resin masters well.'],
    ['Plaster', 'Mix casting plaster as the manufacturer says, sprinkling it into the water, not the other way round. Let plaster molds dry completely before the first cast.'],
    ['Casting resin', 'Polyurethane cures fast and suits series. Epoxy gets hot in thick casts: pour in layers.'],
    ['Casting slip', 'Set the shrinkage under "Model" (slip about 13 %, porcelain about 12 %). The mold is built larger accordingly.'],
    ['Wax, soap, concrete', 'Flow well in silicone molds. Concrete comes out of silicone without release agent.'],
    ['Food', 'Use food-safe silicone only. Do not let printed parts touch food directly.'],
  ],
  troubleList: [
    ['Air bubbles in the casting', 'Pour more slowly and in a thin stream, tap the mold, add vents. Turn the model so that no tip points up without a vent.'],
    ['Material leaks', 'Close the halves more firmly with rubber bands, seal joints on the outside with clay, reduce "Clearance".'],
    ['Silicone stays sticky', 'Weigh the mixing ratio exactly, stir thoroughly, mind the room temperature. With platinum silicone check the master for inhibiting substances.'],
    ['The piece is stuck', 'Red faces show undercuts. Move the seam, choose more mold parts, switch on "Fill undercuts" or use softer silicone.'],
    ['Keys too tight or too loose', 'Adjust "Clearance" under "Details": larger for tight, smaller for loose keys.'],
    ['The pouring channel is too narrow', 'Increase the channel diameter or turn the model so that a broader area lies on top.'],
    ['A plaster half breaks when demolding', 'Choose a thicker wall and increase the draft of the casting boxes.'],
  ],
};

/** ctx: { type, cast, mat, wick, copies } */
export function guide(lang, ctx) {
  const G = lang === 'de' ? DE : EN;
  const key = ctx.type === 'shell' ? 'shell' : `${ctx.type}_${ctx.cast ? 'cast' : 'direct'}`;
  const steps = (G.flows[key] || G.flows.block2_direct).map((s) => s.replace('{mat}', ctx.mat || ''));
  const notes = [];
  if (ctx.type === 'shell') notes.push(G.shellCandle); // no wick channel there: the skin is pierced
  else if (ctx.wick) notes.push(G.wick);
  if (ctx.copies > 1) notes.push(G.copies);
  if (ctx.core) notes.push(G.core);
  return { title: G.title, labels: { steps: G.steps, print: G.print, materials: G.materials, trouble: G.trouble }, steps, notes, printTips: G.printTips, materials: G.materialList, trouble: G.troubleList };
}
export const GUIDE_FLOWS = Object.keys(DE.flows);
