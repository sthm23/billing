export type PlatformBotLanguage = 'ru' | 'uz';

/** Everything the platform bot writes on its own, by Telegram `language_code`. Plain text. */
export interface PlatformBotTexts {
  /** «A-1042» — the application the chat is bound to */
  shareIntro: (label: string, storeName: string) => string;
  shareButton: string;
  verified: string;
  alreadyVerified: string;
  /** The shared contact is somebody else's (forwarded or typed in) */
  notOwnContact: string;
  phoneMismatch: string;
  unknownCode: string;
  alreadyApproved: string;
  /** Plain /start or any text from a chat with no application */
  hello: string;
  /** The chat is bound to an application whose phone is not confirmed yet */
  pleaseShare: string;
}

export const PLATFORM_BOT_TEXTS: Record<PlatformBotLanguage, PlatformBotTexts> =
  {
    ru: {
      shareIntro: (label, storeName) =>
        `Заявка № ${label} («${storeName}») принята. Чтобы подтвердить номер телефона, нажмите кнопку «Поделиться номером» ниже.`,
      shareButton: 'Поделиться номером',
      verified:
        '✅ Номер подтверждён. Администратор проверит заявку, ответ придёт в этот чат.',
      alreadyVerified:
        'Номер уже подтверждён. Администратор проверит заявку, ответ придёт в этот чат.',
      notOwnContact:
        'Нужен ваш собственный номер: нажмите кнопку «Поделиться номером», а не отправляйте чужой контакт.',
      phoneMismatch:
        'Этот номер не совпадает с номером в заявке. Поделитесь номером, указанным в заявке, или исправьте номер в приложении STHM.',
      unknownCode:
        'Ссылка недействительна. Отправьте заявку в приложении STHM — после этого откроется новая ссылка.',
      alreadyApproved:
        'Заявка уже одобрена. Войдите в приложение STHM под своим логином.',
      hello:
        'Здравствуйте! Это бот STHM. Чтобы зарегистрировать магазин, отправьте заявку в приложении STHM.',
      pleaseShare:
        'Чтобы подтвердить номер телефона, нажмите кнопку «Поделиться номером» ниже.',
    },
    uz: {
      shareIntro: (label, storeName) =>
        `№ ${label} ariza («${storeName}») qabul qilindi. Telefon raqamini tasdiqlash uchun quyidagi «Raqamni ulashish» tugmasini bosing.`,
      shareButton: 'Raqamni ulashish',
      verified:
        '✅ Raqam tasdiqlandi. Administrator arizani tekshiradi, javob shu chatga keladi.',
      alreadyVerified:
        'Raqam allaqachon tasdiqlangan. Administrator arizani tekshiradi, javob shu chatga keladi.',
      notOwnContact:
        'O‘zingizning raqamingiz kerak: «Raqamni ulashish» tugmasini bosing, boshqa odamning kontaktini yubormang.',
      phoneMismatch:
        'Bu raqam arizadagi raqamga mos kelmadi. Arizada ko‘rsatilgan raqamni ulashing yoki STHM ilovasida raqamni to‘g‘rilang.',
      unknownCode:
        'Havola yaroqsiz. STHM ilovasida ariza yuboring — shundan keyin yangi havola ochiladi.',
      alreadyApproved:
        'Ariza allaqachon tasdiqlangan. STHM ilovasiga o‘z loginingiz bilan kiring.',
      hello:
        'Assalomu alaykum! Bu STHM boti. Do‘konni ro‘yxatdan o‘tkazish uchun STHM ilovasida ariza yuboring.',
      pleaseShare:
        'Telefon raqamini tasdiqlash uchun quyidagi «Raqamni ulashish» tugmasini bosing.',
    },
  };

/** The admin group reads Russian. `label` is «A-1042». */
export const ADMIN_TEXTS = {
  newApplication: (label: string, storeName: string, owner: string) =>
    `🆕 Новая заявка ${label}: «${storeName}», владелец ${owner}. Откройте приложение: Профиль → Магазины → Заявки.`,
  resubmitted: (label: string, storeName: string) =>
    `🔁 Заявка ${label} («${storeName}») отправлена повторно после правок.`,
  phoneVerified: (label: string) =>
    `📱 Заявка ${label}: телефон подтверждён в Telegram.`,
} as const;

/** The decision about an application, sent to the applicant's chat. Plain text. */
export const APPLICANT_TEXTS: Record<
  PlatformBotLanguage,
  {
    approved: (label: string, storeName: string, login: string) => string;
    rejected: (label: string, reason: string) => string;
  }
> = {
  ru: {
    approved: (label, storeName, login) =>
      `✅ Заявка ${label}: магазин «${storeName}» подтверждён. Войдите в приложение STHM под логином ${login} и паролем, который указали при регистрации, — и добавьте склады, сотрудников и товары.`,
    rejected: (label, reason) =>
      `Заявка ${label} отклонена. Причина: ${reason}

Исправьте данные в приложении STHM (кнопка «Исправить заявку») и отправьте заявку повторно.`,
  },
  uz: {
    approved: (label, storeName, login) =>
      `✅ ${label} ariza: «${storeName}» do‘koni tasdiqlandi. STHM ilovasiga ${login} login va ro‘yxatdan o‘tishda ko‘rsatgan parolingiz bilan kiring — ombor, xodim va tovarlarni qo‘shing.`,
    rejected: (label, reason) =>
      `${label} ariza rad etildi. Sabab: ${reason}

Ma’lumotlarni STHM ilovasida to‘g‘rilang («Arizani to‘g‘rilash» tugmasi) va arizani qayta yuboring.`,
  },
};
