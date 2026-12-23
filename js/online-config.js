// online-config.js — настройка общей онлайн-таблицы лидеров (необязательно).
//
// Игра статическая (GitHub Pages), поэтому общую таблицу лидеров хранит
// внешняя база — Firebase Realtime Database (бесплатный тариф Spark).
// Пока databaseURL пустой, таблица работает только в этом браузере
// (localStorage) — как раньше.
//
// Как включить общую таблицу (подробно — в README.md):
//   1. Создайте проект на https://console.firebase.google.com/
//   2. Build → Realtime Database → Create Database (регион, например europe-west1).
//   3. Вкладка Rules → вставьте содержимое firebase-rules.json → Publish.
//   4. Скопируйте URL базы (он показан над вкладками Data/Rules) и вставьте ниже.
//   5. Перезагрузите страницу: под заголовком «Таблица лидеров» появится
//      «Общая таблица · онлайн», а рекорды начнут отправляться в базу.
//
// Пример:
//   window.SEVERNAYA_ONLINE_CONFIG = {
//     databaseURL: 'https://severnaya-tropa-default-rtdb.europe-west1.firebasedatabase.app',
//     root: 'severnaya-tropa-v1',
//   };
window.SEVERNAYA_ONLINE_CONFIG = {
  databaseURL: '',
  root: 'severnaya-tropa-v1',
};
