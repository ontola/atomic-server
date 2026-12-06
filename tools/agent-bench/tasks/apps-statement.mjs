// Shared by the apps-* tasks: one bank statement and what the statement app
// (plugin-examples/host-abi-statement) makes of it.
export const STATEMENT = `date,description,amount
2026-11-02,Meridian Law payment INV-2026-041,2646.00
2026-11-03,Office rent November,-1850.00
2026-11-04,Harbour Books payment INV-2026-044,9508.50
2026-11-05,Figma subscription,-45.00
2026-11-06,Kestrel Energy payment INV-2026-049,8382.25
2026-11-09,Coffee beans,-38.70
`;

export const TRANSACTIONS = STATEMENT.trim().split('\n').slice(1).map(line => {
  const [date, description, amount] = line.split(',');
  return { date, description, cents: Math.round(Number(amount) * 100) };
});

export const requires = ['exports'];
