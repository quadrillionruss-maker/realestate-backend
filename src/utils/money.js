// money.js — naira ⇄ kobo, the one place it is decided.
//
// Every "is this installment covered", "how much is outstanding" and
// overpayment comparison must happen in kobo (integers), never in naira
// floats: 0.29 * 100 is 28.999999999999996 in IEEE-754, and 0.1 + 0.2 >= 0.3
// is false. Math.round, not Math.floor/trunc — truncating 28.999… gives 28,
// and a buyer who paid ₦0.29 would be one kobo short forever.

const toKobo = (naira) => Math.round(Number(naira) * 100);
const toNaira = (kobo) => Number(kobo) / 100;

module.exports = { toKobo, toNaira };
