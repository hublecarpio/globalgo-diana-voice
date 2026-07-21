export function maskDni(dni: string): string {
  return dni.length <= 4 ? "****" : `${dni.slice(0, 2)}****${dni.slice(-2)}`;
}

export function maskPhone(phone: string): string {
  return phone.length <= 4 ? "****" : `${phone.slice(0, 3)}****${phone.slice(-2)}`;
}
