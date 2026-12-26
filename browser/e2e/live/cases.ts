export interface Case {
  id: string;
  /** What the person types. A second one follows once the app is done. */
  messages: string[];
  /** A table that is in the drive already, which the app is about. */
  table?: {
    name: string;
    rowName: string;
    columns: { name: string; type: 'text' | 'number' }[];
    rows: Record<string, string | number>[];
  };
}

/**
 * Typed the way a person would: what they want, not how to build it. Between
 * them they need the things that go wrong: more tables, a column with fixed
 * choices that is saved and read back (`rekening`), a canvas, a timer.
 */
const FIRST: Case[] = [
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

/** Others, so that a change does not only help the first ones: pictures,
 *  calculating, dates, a chart, using it again, and a table that is there. */
const SECOND: Case[] = [
  {
    id: 'memory',
    messages: [
      'Maak een memoryspel voor mijn dochter van 5. Ik wil zelf woorden of plaatjes kunnen toevoegen, en de beste tijden moeten bewaard blijven.',
    ],
  },
  {
    id: 'recepten',
    messages: [
      'Ik wil een receptenboek waarin ik mijn eigen recepten zet. Als ik kies voor hoeveel mensen ik kook, moeten de hoeveelheden meteen meeveranderen.',
    ],
  },
  {
    id: 'gewoontes',
    messages: [
      'Maak een app voor mijn gewoontes, met een groot scherm voor vandaag waarop ik ze kan afvinken. Laat bij elke gewoonte zien hoeveel dagen achter elkaar het al gelukt is.',
    ],
  },
  {
    id: 'inpaklijst',
    messages: [
      'Maak een app voor mijn inpaklijst voor vakantie, waarin ik kan afvinken wat al in de koffer zit. Bij een volgende reis wil ik dezelfde lijst opnieuw kunnen gebruiken.',
    ],
  },
  {
    id: 'toernooi',
    messages: [
      'Ik organiseer een voetbaltoernooi. Maak een app waarin ik teams invul, die dan maakt wie tegen wie speelt, en waar ik de uitslagen invul en de stand zie.',
    ],
  },
  {
    id: 'hardlopen',
    messages: [
      'Maak een app waarin ik bijhoud hoeveel kilometer ik heb hardgelopen, met een grafiek zodat ik zie of het beter gaat.',
      'Laat ook het gemiddelde per week zien',
    ],
  },
  {
    id: 'planten',
    table: {
      name: 'Mijn planten',
      rowName: 'Plant',
      columns: [
        { name: 'Kamer', type: 'text' },
        { name: 'Water om de zoveel dagen', type: 'number' },
      ],
      rows: [
        { name: 'Monstera', Kamer: 'Woonkamer', 'Water om de zoveel dagen': 7 },
        { name: 'Cactus', Kamer: 'Keuken', 'Water om de zoveel dagen': 21 },
        { name: 'Varen', Kamer: 'Badkamer', 'Water om de zoveel dagen': 3 },
      ],
    },
    messages: [
      'In Mijn planten staat al welke planten ik heb. Maak daar een app bij waarmee ik kan aangeven dat ik een plant water heb gegeven, en die laat zien welke plant als eerste weer aan de beurt is.',
    ],
  },
];

/** By the number of the set. */
export const SETS = [FIRST, SECOND];
