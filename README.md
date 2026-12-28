# PDF Editor Pro

Editor PDF web en español. Aplicación estática de HTML, CSS y JavaScript: sin servidor de aplicación, cuentas, base de datos, historial ni registro de documentos. Los PDF y las imágenes se procesan en la memoria del navegador. El usuario descarga el resultado cuando lo desea.

## Publicar en GitHub Pages

1. Crea un repositorio en GitHub, por ejemplo `pdf-editor-pro`.
2. Descomprime este ZIP. Sube **todo su contenido** a la raíz del repositorio: `index.html`, `styles.css`, `app.js`, `vendor/`, `README.md`, `.nojekyll` y `.gitignore`.
3. Haz commit a la rama `main`.
4. En **Settings → Pages**, elige la publicación desde una rama (Deploy from a branch), selecciona `main` y la carpeta `/ (root)`. Guarda.
5. Abre la URL indicada por GitHub Pages cuando termine de publicar. Habitualmente será `https://TU-USUARIO.github.io/pdf-editor-pro/`.

GitHub Pages sirve los archivos de la aplicación, no los PDF abiertos por ella. No subas a GitHub tus documentos contables, contraseñas ni archivos privados. La publicación de un repositorio privado depende del plan de GitHub; un sitio publicado no necesariamente es privado.

### Alternativa: subir desde la terminal

Después de crear el repositorio vacío, abre una terminal en la carpeta que contiene `index.html`:

```bash
git init
git add .
git commit -m "Versión inicial de PDF Editor Pro"
git branch -M main
git remote add origin https://github.com/TU-USUARIO/pdf-editor-pro.git
git push -u origin main
```

Reemplaza `TU-USUARIO` por tu cuenta. No incluyas documentos de trabajo en el repositorio.

## Ejecutar en el computador

No necesita instalar dependencias de JavaScript. Para usar el editor localmente, basta con servir esta carpeta por HTTP. Si tienes Python instalado:

```bash
python -m http.server 8000
```

Abre `http://localhost:8000` en Chrome, Edge o Firefox actualizado. No abras directamente `index.html` mediante doble clic, ya que el navegador puede bloquear los módulos y el worker por políticas de seguridad.

## Herramientas

- Abrir uno o varios PDF y combinarlos.
- Corregir visualmente un texto existente: selecciona **Corregir texto**, haz clic en el fragmento y escribe el texto nuevo.
- Agregar texto, modificar tamaño, color y negrita.
- Resaltar o cubrir áreas.
- Insertar imágenes, sellos o firmas; también puedes dibujar una firma a mano alzada.
- Seleccionar, mover, ajustar y eliminar las ediciones de la sesión.
- Insertar páginas en blanco, mover páginas, rotarlas, eliminarlas y extraer una página.
- Descargar el PDF final o abrir el visor del navegador para imprimirlo.

## Estructura

```text
index.html                 Interfaz y controles
styles.css                 Diseño adaptable
app.js                     Lógica de edición y exportación
vendor/
  pdf.min.mjs              PDF.js, render y lectura de texto
  pdf.worker.min.mjs       Worker local de PDF.js
  pdf-lib.bundle.js        pdf-lib y dependencias (exportación)
  cmaps/                   Mapas de caracteres
  standard_fonts/          Fuentes estándar
  wasm/                    Decodificadores
  iccs/                    Perfiles de color
  LICENSE-*                Licencias y avisos de terceros
.nojekyll                  Publicación estática en GitHub Pages
.gitignore                 Exclusiones de archivos y documentos privados
```

## Privacidad y límites importantes

- No hay carga de PDF a servidores, almacenamiento en cookies, localStorage, IndexedDB ni historial. Solo se realizan solicitudes HTTP para los archivos estáticos del editor alojados en el mismo origen. La descarga final sí crea un archivo en el dispositivo, según decida el usuario.
- **Corregir texto** no modifica el flujo original de texto: cubre visualmente el fragmento y dibuja el nuevo contenido. El original puede seguir siendo recuperable o seleccionable. No utilices **Cubrir** como redacción segura de información confidencial. Para PDF escaneados utiliza Cubrir y Texto; esta versión no incorpora OCR.
- Las ediciones se exportan como una capa gráfica PNG transparente de alta resolución. El contenido original se conserva como PDF. No se recalculan fórmulas, tablas o valores relacionados.
- Las firmas insertadas son gráficas, no firmas digitales criptográficas. Editar un PDF firmado digitalmente puede invalidar su firma.
- PDF cifrados o protegidos pueden no abrirse. El editor se orienta a documentos PDF ordinarios; formularios interactivos, características avanzadas, texto vertical, documentos de tamaño excepcional y tipografías complejas pueden requerir herramientas específicas.
- Usa un navegador moderno y revisa el PDF resultante antes de imprimirlo o enviarlo.

## Dependencias incluidas

PDF.js (pdfjs-dist 5.6.205, compilación legacy) — Apache-2.0.
pdf-lib 1.17.1 — MIT. Sus dependencias se incluyen en el bundle; sus licencias se encuentran bajo `vendor/`.

No requiere CDN externo ni clave API.

## Validación

Se comprobaron la sintaxis de JavaScript y, en una prueba de procesamiento, la apertura de un PDF de ejemplo, la detección de texto, corrección visual, resaltado, reordenamiento, rotación, extracción, exportación y renderizado del PDF resultante. No se ha verificado esta versión de extremo a extremo en una sesión interactiva de navegador ni se ha publicado en un repositorio.
