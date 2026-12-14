# BB-8 Survey

Una app Android nativa nueva para el Sphero BB-8. Se instala en paralelo a la
app anterior y no toca sus mapas. Funciona localmente, sin cuenta ni cámara.
El primer objetivo no es un benchmark: es que puedas manejar tu robot y que
una ruta ordenada en la pantalla ocurra de verdad en tu piso.

## Mando, mapa y droide

- **Manejar desde el mapa:** podés usar un DualShock 4 emparejado con Android
  o desplegar el joystick táctil. Al manejar, el mapa sigue mostrando al robot
  y el piso recorrido. El joystick nunca coloca un destino. STOP queda a mano.
- **Navegación:** una ruta en vista previa es una orden aparte; cancelala para
  usar el mando. Si tomás el control mientras hay movimiento autónomo, el primer
  gesto frena. Soltá o centrá el mando antes de volver a moverlo.
- **BE-08:** probá tres voces originales por el parlante del teléfono y tres
  bailes breves. El robot solo baila después de una confirmación deliberada
  y con sus resguardos activos. [Voces, bailes y prueba segura](docs/personality.md).

[Ver las pantallas](docs/screens/README.md)

## Qué ves en el mapa

- **Piso medido:** lo que cubrió el cuerpo, descontando la incertidumbre de su
  posición. Un camino fino no prueba que todo alrededor sea transitable.
- **Contactos e hipótesis:** la app agrupa contactos compatibles, no los trata
  como mediciones de distancia. Una pared probable no se vuelve un hecho por
  aparecer dibujada. Los recorridos que la contradicen pueden corregirla.
- **No entrar:** dibujá una zona que no querés que cruce. También podés borrarla.
- **Explorar:** seleccioná un borde y mirá qué parte propone comprobar. Es una
  incursión corta y lenta; no cruza toda una zona desconocida de una sola vez.
  Si hay contacto, frena. No hay un número de choques que deba alcanzar.
- **Ir:** enlaza puntos que ya tienen una ruta medida. Podés añadir paradas y
  confirmar el trazado antes de iniciar. Si no hay camino verificado, no improvisa
  cruzando espacio desconocido.
- **Origen:** el mapa usa la cruz y flecha que marcaste en el piso. Al cargarlo
  realineá desde la misma marca y orientación. No hay reconocimiento automático
  de lugar ni detección de la base.

## Build y pruebas

Instalá JDK 17 o 21 y Android SDK 35 con build-tools 35.0.0. Desde este directorio:

```sh
./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug
./gradlew :app:installDebug   # con el teléfono conectado
```

En Windows usá `gradlew.bat`. Desde Android Studio, abrí este directorio como
proyecto aparte. El wrapper fija Gradle y comprueba su hash. El APK de debug
se instala como `app.bb8.rewrite`.

**Antes de soltarlo en la habitación:** [prueba en el piso](docs/manual-validation.md).
Primero confirmá control manual y STOP. La autonomía real se habilita
explícitamente por conexión después de alinear el origen. La app pide una
orden ROLL realmente transmitida, al menos 3 cm estimados por el localizador
y STOP pulsado. Confirmá con tus ojos que rodó y frenó: ese número es una
comprobación inicial de telemetría, no una medición de distancias real. Empezá con espacio
despejado, alejado de escaleras y mascotas. STOP, límites, pérdida de telemetría
y pausa de la app no dependen del mapa. El frenado por pérdida de BLE se verifica
en hardware: el teléfono no puede garantizar que una orden llegue con el enlace caído.
La demo no usa Bluetooth y sus mapas se guardan separados.

## Alcance

Kotlin y Compose en Android; mapa, planificación y simulación en Kotlin/JVM
independiente de Android. No hay RL ni pesos entrenados: el mapa razona sobre
evidencia reversible. Una política entrenada solo tiene sentido después de
medir si mejora el trabajo en el robot. No se trasladan los resultados
históricos de la app anterior a esta versión.

Los gráficos, colores y sonidos se crean para esta app. No contiene material
extraído de películas, grabaciones oficiales, logos ni assets de la aplicación
original. BB-8 y Star Wars pertenecen a sus titulares; proyecto no oficial.
