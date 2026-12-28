// money.js — naira ⇄ kobo, the one place it is decided.
//
// Every "is this installment covered", "how much is outstanding" and
// overpayment comparison must happen in kobo (integers), never in naira
// floats: 0.29 * 100 is 28.999999999999996 in IEEE-754, and 0.1 + 0.2 >= 0.3
// is false. Math.round, not Math.floor/trunc — truncating 28.999… gives 28,
// and a buyer who paid ₦0.29 would be one kobo short forever.

const toKobo = (naira) => Math.round(Number(naira) * 100);
const toNaira = (kobo) => Number(kobo) / 100;

// How many decimals an amount is SHOWN with: none for whole naira, two when it has
// kobo. Kobo are never rounded out of sight — ₦2,166,666.66 shown as ₦2,166,667
// leaves a buyer who pays that figure arguing about ₦0.34.
const nairaDecimals = (naira) => {
  const digits = Math.round(Math.abs(Number(naira) || 0) * 100) % 100 ? 2 : 0;
  return { minimumFractionDigits: digits, maximumFractionDigits: digits };
};

module.exports = { toKobo, toNaira, nairaDecimals };
