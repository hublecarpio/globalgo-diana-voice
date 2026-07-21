export type CustomerSnapshot = {
  id: string;
  dni: string;
  fullName: string;
  birthDate: Date | string;
  phonePrimary: string;
  phoneWhatsapp?: string | null;
  vehicleModel?: string | null;
  currentOverdueInstallments: number;
  weeklyInstallmentAmount: number | string;
  totalOverdueAmount: number | string;
  delinquencyStage: number;
  lastPaymentDate?: Date | string | null;
  brokenPromisesCount: number;
  trustVoteUsed: boolean;
  doNotCall: boolean;
  askedIfRobot: boolean;
};
