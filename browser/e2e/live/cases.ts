export interface Case {
  id: string;
  /** What the person types. A second one follows once the app is done. */
  messages: string[];
}

/**
 * Typed the way a person would: what they want, not how to build it. Between
 * them they need the things that go wrong: more tables, a column with fixed
 * choices that is saved and read back (`rekening`), a canvas, a timer.
 */
export const CASES: Case[] = [
  {
    id: 'tafels',
    messages: [
      'Maak een app waarmee mijn kind de tafels van 1 tot 10 kan oefenen. Ik wil de score zien en ook hoe de vorige rondes gingen.',
      'Kun je erbij maken dat je zelf kiest welke tafel je oefent?',
    ],
  },
  {
    id: 'intervaltimer',
    messages: [
      'Ik wil een intervaltimer voor het sporten, met werktijd, rusttijd en aantal rondes. Bewaar elke training die ik doe.',
    ],
  },
  {
    id: 'tafelschikking',
    messages: [
      'Maak een tafelschikking voor onze bruiloft. Ik wil gasten en tafels kunnen toevoegen en mensen aan een andere tafel kunnen zetten.',
    ],
  },
  {
    id: 'rekening',
    messages: [
      'Maak een app om kosten te delen met vrienden. We vullen in wie wat betaald heeft en of het voor eten, vervoer, verblijf of iets anders was. Dan zie je wie wat aan wie moet betalen. Ik wil ook alleen de uitgaven van één soort kunnen bekijken.',
      'Soms doet niet iedereen mee. Laat me per uitgave kiezen voor wie die is.',
    ],
  },
  {
    id: 'tekenbord',
    messages: [
      'Ik wil een tekenbord waar mijn kinderen op kunnen tekenen. Tekeningen moeten bewaard worden, zodat ze die later weer kunnen openen.',
    ],
  },
  {
    id: 'schaken',
    messages: [
      'Maak een schaak-app waarin ik tegen iemand naast mij kan spelen. Bewaar gespeelde partijen, zodat ik ze later kan terugzien.',
    ],
  },
];
