# Manejo: cuándo gira y cuándo frena

El joystick ya no espera el próximo pulso de 90 ms para comunicar un giro.
Cada movimiento manda el rumbo nuevo. La velocidad sube por etapas; soltar
o pulsar **STOP** no espera a que baje esa rampa. **Todavía falta medir la
respuesta del BB-8 físico**, incluida la distancia de frenado y qué pasa si
se corta Bluetooth.

## Manejar sin salir del mapa

Una vez alineado el origen, **Mapa → Mando** muestra la palanca virtual sin
cerrar el plano. El stick consume su propio gesto: no elige destinos. Fuera
del mando se puede mover o ampliar la vista. En el mismo mapa, la palanca
izquierda de un **DualShock 4** emparejado con Android funciona sin abrir
Mando. Si no responde, movela una vez y soltala para que Android reporte el
centro. Abrir o cerrar el mando virtual no frena si está manejando el DualShock.

- En Zonas, al añadir una parada o al revisar una ruta sin iniciar, las
  palancas no emiten avances. Volver al mapa no retoma una orden anterior.
- Si ya hay una ruta en marcha, el primer gesto válido sólo frena y cancela
  esa ruta. Soltá y volvé a tocar, o centrá y mové la palanca del DualShock
  para empezar a manejar. No hace una transición en plena marcha.
- **STOP** y **Círculo** frenan al presionarlos, incluso fuera del mapa.
  Mientras cualquiera siga presionado, ambos mandos quedan bloqueados.
  Soltar STOP no arranca el robot: hace falta otro gesto, o centrar y mover.

## Qué cambió

- **Un solo mando a la vez.** El dedo manda desde el centro; al entrar en la
  zona muerta, al salir del control o al soltarlo, hay que iniciar otro gesto.
  El pulso de 90 ms sólo sirve si el dedo sigue activo. Un pulso atrasado no
  puede arrancar después de STOP. El mando físico requiere una lectura central
  del mismo dispositivo antes de conducir y de nuevo después de STOP. **B**
  corta el movimiento. Sacar el mando, perder el foco o pausar la app también.
- **Rumbo directo, aceleración limitada.** El radio de la palanca controla la
  velocidad, sin ventaja por empujar en diagonal. Con el dedo al máximo y
  entradas cada 90 ms, las tres primeras órdenes de avance recto pasan de
  **40 de golpe** a **30 → 35 → 40**. Son valores crudos del comando ROLL, no
  cm/s. La rampa parte del último envío, no de la cantidad de eventos del dedo.
  Una ráfaga o una escritura lenta no acumula pasos ni genera un impulso inicial.
- **Girar no es invertir.** Un cambio de 60° o más reduce la velocidad a
  31 como máximo en ese giro. Desde 120° se manda STOP primero. Para volver
  a avanzar hace falta otra entrada vigente, al menos 120 ms desde la
  confirmación de esa escritura y una muestra posterior del localizador con
  velocidad de hasta 5 cm/s. Cambiar de idea a mitad del freno no acorta esa
  espera. Ni el reloj ni el sensor arrancan solos. Son límites conservadores
  para probar, no una calibración del piso.
- **Dos vencimientos separados.** El mando vence a los 280 ms desde la
  entrada, también en el hilo Bluetooth, aunque la pantalla se trabe.
  Independientemente, el transporte vence tras 500 ms sin órdenes o sin
  telemetría válida. El supervisor BLE revisa cada 20 ms además de los eventos.
  Si Android deja de enviar ejes con la palanca fija, BB-8 frena: centrá la
  palanca antes de retomar. Un evento nativo con más de 120 ms de retraso no
  sirve para reanudar la marcha.
- **Posición y enlace.** Al superar 12 cm de incertidumbre estimada se
  bloquea el movimiento, incluso en Bluetooth. Volvé a la marca y alineá.
  Siguen vigentes las protecciones de batería, inclinación, contacto, falta
  de avance y permisos del firmware. Sin protección confirmada sólo hay
  telemetría. No se eleva la velocidad de rotación del firmware, no se
  escriben opciones persistentes ni se usa contramarcha para frenar.

## Medición repetible sin robot

Desde la carpeta de la app:

```sh
./gradlew :core:test :app:testDebugUnitTest --rerun-tasks --info
```

`RobotSessionTest.controlLatencyAcrossInputPhases` usa el programador y el
codificador reales con reloj virtual. Parte de un ROLL en curso y pide un
giro de 90° o STOP a 1, 2, …, 90 ms del primer envío. Compara la antigua
espera hasta el pulso de 90 ms con la entrega directa. Se prueban cinco
demoras del callback de escritura: **1.350 trazas** en total. La tabla da
**mediana / p95 en milisegundos**, hasta que se ofrece el paquete a GATT.

| Demora de la escritura previa | Giro antes | Giro ahora | Espera en cola ahora | STOP ahora |
|---:|---:|---:|---:|---:|
| 8 ms | 44 / 85 | 14 / 55 | 14 / 55 | 0 / 3 |
| 24 ms | 44 / 85 | 14 / 55 | 14 / 55 | 0 / 19 |
| 36 ms | 44 / 85 | 14 / 55 | 14 / 55 | 0 / 31 |
| 96 ms | 50 / 91 | 50 / 91 | 50 / 91 | 50 / 91 |
| 180 ms | 134 / 175 | 134 / 175 | 134 / 175 | 134 / 175 |

La cola y el giro actual coinciden porque el reloj de la prueba no agrega
tiempo de CPU ni de dibujo. Se conservan los 60 ms entre envíos normales.
STOP salta esa espera y las respuestas pendientes del protocolo, pero no
puede cancelar una escritura ATT iniciada. Con un enlace lento, esa escritura
domina la demora. Cero en la tabla significa «misma marca de reloj virtual»,
no frenado instantáneo. Una escritura trabada durante un segundo cierra la
conexión; eso tampoco demuestra que el robot se haya detenido.

Como verificación adicional fuera de la suite, corrí la entrada de
`MainActivity` para gamepad y `UiActions.manual` para el joystick, pasando por
`SurveySession`, el buzón de órdenes y `Bb8Ble` con dobles JVM de Android
(API 26, 30, 31, 32, 33 y 35). Frente a 2.000 movimientos encolados y un
STOP con una escritura pendiente sólo salió el primer avance, seguido del
freno. Con el hilo de pantalla inmóvil y telemetría fresca, la prueba alineada
con el reloj BLE ofreció STOP a los 280 ms. En API 35 las 450 trazas de giro
de este recorrido reprodujeron los percentiles de la tabla. También probé la
demo: avanzar, doblar, soltar y quedar quieto, sin enviar avances al enlace
físico. Estos dobles no ejecutan el render de Compose ni una radio real.

La misma matriz de API también probó el gamepad con el mando virtual oculto,
los cambios de herramientas, la vista previa y la interrupción de rutas o
bailes. Al sostener STOP y Círculo a la vez, el segundo freno siguió activo
al soltar el primero. Se verificaron ambas secuencias de liberación.
En Compose sobre Robolectric (API 35) también probé los eventos del DualShock
inyectados por la Activity: manejo sobre el mapa, bloqueo en Zonas y Sistemas,
arrastre del mando sin crear una ruta y STOP sostenido con el gamepad conectado.
Queda pendiente repetir esas maniobras con el DualShock y el BB-8 físicos.

## Prueba pendiente en el piso

Seguí la [guía de validación](manual-validation.md) con el robot cargado y
espacio libre. Primero hacé un avance corto, soltá y observá el frenado.
Después de verificar que responde, repetí con STOP. Para habilitar rutas, la
app exige además de la orden manual que el localizador haya registrado al
menos 3 cm de desplazamiento y que confirmes personalmente que frenó.

En tres pasadas lentas anotá el piso y, por separado, cuánto tarda en cambiar
de rumbo al pedir un giro suave y cuántos centímetros sigue rodando al soltar
o al pulsar STOP. Si filmás la mano y la esfera juntas, dividí los fotogramas
entre el gesto y la respuesta visible por los cuadros por segundo del video.
Si no se mueve, se desvía o tarda en frenar, no subas la potencia ni habilites
rutas. No provoques un corte del enlace en movimiento.
