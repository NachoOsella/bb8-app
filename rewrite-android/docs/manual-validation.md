# ¿Se mueve BB-8 en el piso real?

**Pendiente de prueba con el robot.** Que la demo llegue a destino no demuestra
que tu BB-8 reciba órdenes ni que mida bien en tu piso. Si falla un paso, frená
y no avances al siguiente.

## Antes de empezar

- Cargá el robot, sacalo de la base y cerrá otras apps que puedan estar conectadas.
  Anotá qué teléfono, versión de Android, versión de la app y piso usaste.
- Buscá un piso plano, despejado y con espacio para frenar. Alejalo de escaleras,
  bordes, mascotas y objetos frágiles. El mapa no detecta desniveles. Tené **STOP**
  a mano y mantené el robot a la vista.
- Con cinta de papel marcá una cruz **A**, una flecha hacia adelante y una
  segunda cruz **B** a **1 metro** de A siguiendo la flecha. Medí desde el
  centro de la esfera, no desde la cabeza.

## 1. Conectar, mover y frenar

1. Activá Bluetooth, tocá **Buscar BB-8**, concedé los permisos de Android y
   elegí tu robot. Debe quedar quieto. Verificá que arriba diga **Bluetooth**
   y no **Simulador**. Si no llegan datos o el mando está bloqueado, abrí
   **Sistemas → Diagnóstico** desde el menú superior.
2. En A, poné la luz trasera hacia vos y la flecha hacia adelante. Tocá
   **Preparar origen → Alinear en la marca**. Esperá que confirme el origen.
3. En **Manejar**, arrastrá apenas desde el centro hacia arriba y soltá.
   Verificá que avance hacia B y frene. Repetí el movimiento corto y tocá
   **STOP** con otro dedo. El robot debe frenar y no arrancar otra vez cuando
   soltás STOP. En manual no esquiva obstáculos. Para habilitar rutas, la app
   exige haber transmitido una orden de giro/avance (ROLL), ver al menos 3 cm
   según el localizador y un STOP explícito después. Eso no reemplaza comprobar
   el avance y el frenado con tus ojos.
4. Ya quieto, desconectá y volvé a conectar. No debe reanudar el movimiento.
   Volvé a A, alineá y repetí la prueba de STOP antes de habilitar rutas.

### Mando sobre el mapa

Ya alineado, probá **Mapa → Mando**. Arrastrá apenas desde el centro del stick
virtual y soltá. El gesto no debería dejar seleccionado un destino. Arrastrá
o acercá el mapa fuera del stick para mover sólo la vista.

Para probar el DualShock 4, emparejalo antes desde los ajustes Bluetooth de
Android. Volvé a **Mapa** con el mando virtual cerrado. Mové una vez la
palanca izquierda y soltala, así Android registra el centro. Después movela
un poco para probar avance y giro. **Círculo** debe frenar sin cerrar el mapa.
Con el robot quieto, comprobá que la palanca no active movimiento en **Zonas**,
**Parada** o con una ruta pendiente de revisión. Cuando cierres esa vista,
no debe retomar hasta que vuelvas a centrar y mover.

Si no frena, no pruebes autonomía ni provoques un corte de Bluetooth en marcha.
Un STOP enviado desde el teléfono no garantiza el frenado si ya se perdió el enlace.

## 2. Medir cuánto se desvía

En A, alineá otra vez con la misma flecha. Manejá hasta B y frená. Con la
cinta, medí el desplazamiento lateral X y el avance Y desde A. Anotá también
X e Y de **Manejar** o **Sistemas → Diagnóstico**. Volvé manejando a A y
repetí las mediciones **antes de acomodarlo**. Hacé tres pasadas. Realineá
desde A antes de cada una. Usá otra tabla si cambiás de piso.

| Pasada | En B: X/Y real (cm) | X/Y app | En A: X/Y real (cm) | X/Y app | Contactos |
|---|---|---|---|---|---|
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |

Ejemplo: si al volver la app marca (0, 0) pero la esfera quedó 6 cm a la
derecha y 8 cm adelante, el error real es 10 cm. **Error est.** es una
estimación, no esa medición. Si la posición salta, los ejes están invertidos
o el desvío es comparable con el espacio libre a los costados, no inicies rutas.

## 3. Enseñarle una vuelta y pedirle que la repita

1. Elegí un trayecto corto y visible por un costado de una mesa estable. Desde
   A, manejá hasta una nueva marca C y regresá por el mismo lado. El mapa
   debe colorear sólo la franja recorrida, no el centro de la mesa.
2. De vuelta en A, tocá **Volver a alinear en la marca** con la misma
   orientación. No uses **Nuevo mapa**: perderías el recorrido sin guardar.
   Si antes guardaste y cargaste el mapa, queda en vista previa hasta alinear.
3. En **Mapa → Ir a**, señalá C. Revisá la línea sin arrancar: no debe cortar
   por la mesa ni por una zona vacía. En **Zonas → Excluir** tapá el único
   paso conocido. Al volver a elegir C debe rechazar la ruta. Usá
   **Zonas → Quitar** para borrar esa exclusión.
4. Si ya comprobaste que STOP lo frenó en esta conexión, marcá la casilla
   en **Sistemas** y tocá **Habilitar rutas para esta conexión**. Confirmá
   que el camino físico sigue libre. Elegí C otra vez, revisá la ruta y tocá
   **Iniciar**. Medí dónde se detuvo. Usá el botón de la casa para revisar
   el regreso a A antes de iniciarlo. Anotá cada llegada, pausa, error y
   contacto. Si dice que llegó pero quedó lejos, es una falsa llegada.
5. Aparte, probá **Explorar** sobre un borde del recorrido con espacio
   despejado. Revisá el tramo naranja: debe comprobar sólo un tramo corto
   y frenar. Una línea amarilla es una pared probable, no piso confirmado.
   No busques golpes para probarlo. Pulsá STOP si insiste o se desvía.

**Hacé tramos cortos.** La confianza baja con los metros acumulados desde
la última alineación, incluida la vuelta. El presupuesto inicial de error
del enlace real equivale a unos 4 m de recorrido total en condiciones
ideales (2 cm iniciales + 2,5 cm por metro, límite de 12 cm). Puede agotarse
antes. No es una promesa de precisión. Para recuperar la referencia, volvé
a la misma cruz A y a su flecha antes de alinear. Hacerlo en otro lugar
desplazaría el mapa respecto del piso.

## Si no se mueve

Anotá el paso, la hora y el mensaje que dejó **Sistemas → Diagnóstico**.
Guardá también los intentos que fallaron.

- **No aparece o no conecta:** revisá Bluetooth, permisos, carga y otras apps.
- **Conecta pero no habilita el mando:** mirá batería, recepción de posición
  y el motivo del bloqueo. No saltees una protección.
- **Joystick sí, rutas no:** verificá origen, prueba de STOP, habilitación
  en esta conexión y si el destino tiene un paso medido. Anotá el error estimado.
- **Hay orden pero no avanza:** comprobá si aparecen escrituras de movimiento
  y si cambian X/Y. Que el teléfono haya escrito por Bluetooth no demuestra
  que la esfera giró. No subas la potencia para tapar esa diferencia.
- **Avanza en otra dirección:** frená y compará la flecha, la trayectoria
  física y el mapa. Si compartís una captura o video, evitá mostrar personas,
  direcciones e identificadores Bluetooth.

## Qué se puede repetir sin hardware

En **Abrir simulador**, el mapa de práctica se reconstruye con movimientos
simulados previos. Incluye dos contactos separados, un recorrido alrededor de
una mesa y la vuelta al origen. Probá **Ir a** sobre el tramo de enfrente:
debería ir por un costado, no saltar por el medio. Si acabás de reiniciar el
teléfono y no aparece la vuelta, abrí de nuevo el simulador tras un minuto.

Desde la carpeta de la app, ejecutá:

```sh
./gradlew :core:test --tests 'app.bb8.rewrite.sim.*' --rerun-tasks --info
```

- **SurveyIntegrationTest:** compara un hueco y una pared sin mostrarle la
  geometría al controlador. Prueba el desvío por zonas excluidas, el regreso
  tras cargar un mapa, una silla nueva en piso recorrido y un motor que no avanza.
- **SurveyStressTest:** 32 recorridos con ángulos, cadencias y frenados distintos,
  más 24 con trayectos, ritmos y demora variables. Todos empiezan con un camino
  enseñado a mano; no miden la exploración completa de una habitación. Cuenta
  idas y vueltas sobre todos los inicios. Cada vuelta completa incluye cuatro
  controles de paso a 12 cm de los giros previstos. Una llegada anunciada a
  más de 10 cm del destino físico simulado cuenta como falsa.
- **RoomSimulatorTest:** comprueba inercia, latencia, contacto del cuerpo, ruido
  repetible y pausas. Mantenerse contra una pared cuenta una vez. Alejarse y
  volver a impactar dentro de un diámetro de un contacto reciente suma una repetición.

Las líneas `turns` y `mixed` muestran los resultados. `previewP95us` y
`updateP95us` son tiempos en microsegundos de planificación y control en
esa JVM. No incluyen Bluetooth, dibujo del mapa ni latencia del teléfono.
Las cifras de movimiento, frenado y ruido del simulador son hipótesis de prueba.

### Resultado de referencia del núcleo (14/12/2026)

Gradle 8.11.1, Temurin 21, Linux. Los 13 tests del paquete pasaron. Para
repetir esta corrida con el SDK y las dependencias ya instaladas en caché:

```sh
gradle --offline --no-daemon --max-workers=2 --no-build-cache \
  -Dorg.gradle.vfs.watch=false '-Dorg.gradle.jvmargs=-Xmx768m -Dfile.encoding=UTF-8' \
  -Pkotlin.compiler.execution.strategy=in-process \
  :core:test --tests 'app.bb8.rewrite.sim.*' --rerun-tasks --info
```

| Escenarios | Ida | Ida y vuelta | Pasos por giros | Contactos / repeticiones | Falsas llegadas | Mayor error al frenar |
|---|---:|---:|---:|---:|---:|---:|
| `turns` | 32/32 | 32/32 | 128/128 | 0 / 0 | 0 | 3,1 cm |
| `mixed` | 24/24 | 24/24 | 96/96 | 0 / 0 | 0 | 2,1 cm |

En esa corrida, el percentil 95 de planificación y control fue de 809 y
20 µs en `turns`, y de 1954 y 80 µs en `mixed`. Los tiempos varían con la
máquina y la carga. La distancia real simulada del peor tramo representó un
108 % y un 106 % del camino nominal, respectivamente.

Estos 56 casos sirvieron para ajustar el seguimiento de las curvas. Son pruebas
de regresión, no una estimación de éxito en casas nuevas. El cero en contactos
corresponde a las rutas ya aprendidas, no a las pruebas de obstáculos ocultos:
en esas pruebas sí hay un primer contacto y se verifica que no insista.
