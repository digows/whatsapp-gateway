/**
 * A Brazilian mobile in digits, with or without the ninth digit. Without it, the ones that got a 9 start with 6, 8
 * or 9; a 7 can also be a trunking phone that never got one.
 */
const brazilianMobile = /^55([1-9]\d)9?([689]\d{7})$/u;

function withoutNinthDigit(number: string): string
{
  return number.replace(brazilianMobile, "55$1$2");
}

/**
 * Whether two numbers in digits are the same phone. WhatsApp keeps the Brazilian mobiles created before the ninth
 * digit without it, while people type them with it. A landline with a 9 before it is another phone.
 */
export function isSamePhone(first: string, second: string): boolean
{
  return withoutNinthDigit(first) === withoutNinthDigit(second);
}
