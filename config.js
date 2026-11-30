/* Norte: conexión con tu base de datos (Firebase).
   Copia aquí los dos datos de tu proyecto: Firebase › ⚙ Configuración del proyecto › General › Tus apps › SDK setup and configuration.
   No son secretos: lo que protege tus datos son las reglas de Firestore y tu contraseña.
   Si los dejas vacíos, Norte funciona en modo «solo este dispositivo».
   dataUrl es la dirección de tu intermediario de precios (Cloudflare); vacío = sin precios automáticos. */
window.NORTE_CFG = window.NORTE_CFG || {
  apiKey: "AIzaSyDKqd-E00YexB9Y1GK2vfrei1XeXbDK2kM",
  projectId: "norte-c5cdb",
  dataUrl: "https://norte-datos.saenzdejesusgorka.workers.dev"
};
