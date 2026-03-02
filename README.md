# StockMaster Pro

Aplicación de recepción de stock con:
- Carga de productos con SKU, nombre, cantidad y notas.
- Captura de fotos (frente/reverso) usando cámara en celular.
- Exportación de datos a CSV y descarga de la base SQLite.
- Configuración de **Google Drive Backup** (link externo) para tu flujo de respaldo.

## Requisitos
- Docker + Docker Compose

## Ejecutar con Docker

1. Construir y levantar:
   ```bash
   docker compose up --build -d
   ```
2. Abrir en navegador:
   - `http://localhost:3000`

La app guarda datos persistentes en:
- `./data` (base SQLite `stock.db`)
- `./uploads` (fotos)

## Cámara en celular

Para que funcione correctamente en móviles:
- Usa HTTPS en producción (o red local segura).
- En iPhone/Safari, el navegador solo habilita cámara en contexto seguro (HTTPS) o localhost.

La app incluye un fallback: si no se puede abrir cámara en vivo, abre selector de imagen con `capture="environment"`.

## Funcionalidades de respaldo

- **CSV**: botón en encabezado para descargar reporte.
- **BD**: botón en encabezado para descargar `stock.db`.
- **Google Drive Backup**: en Ajustes puedes guardar el link de tu carpeta de Drive para mantener tu flujo externo de respaldo de imágenes.

## Desarrollo local

```bash
npm install
npm run dev
```

## Google Drive (subida real de imágenes)

La app ahora puede:
- Subir imágenes a Google Drive y guardar en SQLite solo la URL + `fileId` de Drive.
- Mostrar esas imágenes desde Drive en las tarjetas y en la vista ampliada.
- Eliminar la imagen en Drive cuando se elimina una foto puntual o todo el producto.

### Configuración necesaria
1. Crea un **Access Token OAuth 2.0** con scope de Drive (ej: `https://www.googleapis.com/auth/drive`).
2. En **Ajustes** carga:
   - `Link de carpeta` (o el `ID de carpeta` manual).
   - `Access Token OAuth de Google Drive`.
3. Guarda la configuración.

> Si no hay token o carpeta válida, la app usa fallback local en `./uploads`.

