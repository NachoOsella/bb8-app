# Revisión visual y de uso

[Ver las capturas de la app](screens/README.md)

Consola de campo inspirada en Star Wars: placa marfil, controles con rebajes
naranja, retícula de fósforo y un canal de radio para el BB-8. La ilustración
del droide, los dos soles de Tatooine, los símbolos, el mando y la forma de
onda son dibujos propios. No se incorporan fotogramas, tipografías ni audio
de la película. El mapa dibuja evidencia sin efectos persistentes que
compitan con la posición o el frenado.

## Cambios por pantalla

- **Conexión.** La escena se adapta al alto sin ocupar la pantalla completa.
  Bluetooth y simulación conservan entradas distintas. La simulación no
  solicita permiso para operar el robot físico.
- **Mapa.** Los contactos, paredes probables, origen y zonas tienen
  símbolos distintos. Solo los tramos recorridos se marcan como medidos.
  La ruta aprobable es celeste; el tramo de prueba es discontinuo y naranja.
  Abrir el mando no vuelve a centrar ni cambia la escala elegida.
- **Mando dentro del mapa.** Abrí **Mando** para arrastrar el joystick sin
  salir del plano. El mapa sigue admitiendo desplazamiento, zoom y
  recenter. En ventanas muy bajas el mando pasa a una banda debajo del
  plano. Soltar o salir de la zona de toque cancela el gesto. Un mando
  PS4 emparejado puede manejar sobre el mapa sin abrir el joystick
  táctil. La vista previa de una ruta bloquea ambos mandos hasta
  descartarla o iniciar. Durante una ruta activa, el primer gesto
  deliberado interrumpe el recorrido; hay que soltar o centrar antes de
  asumir el control. Editar zonas y paradas no registra un movimiento.
- **Manejo en pantalla completa.** Comparte el joystick de Mapa, con rumbo
  hacia adelante y un centro que no se desplaza al cambiar el estado del
  gesto. El manejo manual no evita obstáculos.
- **Droide.** Tres voces del teléfono que no mueven el robot y tres bailes
  seleccionables. Elegir un baile solo abre la confirmación. En sesión real
  la app exige la preparación de movimiento y una confirmación nueva de
  que el BB-8 está quieto y el piso está despejado. En simulador el baile
  nunca envía movimiento al robot físico. Se ve cuál rutina corre y su
  progreso por pasos.
- **Sistemas.** Preparación del origen, guardado local y explicación del
  mapa con los símbolos reales. El permiso de audio y el diagnóstico se
  manejan acá.

**STOP** queda siempre visible. El toque frena al apoyar el dedo, no al
levantarlo. Sostenerlo no deja que otra mano retome el mando. Perder el
foco o cambiar a una pantalla que no admite manejo cancela la entrada.

## Verificación

Se abrió **MainActivity** con Robolectric, Android 35 y gráficos nativos,
con la habitación real del simulador y eventos Compose. El recorrido
verificó el mapa, una ruta de 183 cm, el mando en pausa durante esa vista
previa, su reactivación al descartarla, la edición de zonas, el mando a
pantalla completa, las voces, la confirmación de baile, un baile simulado,
STOP y el guardado. Se usaron eventos táctiles Android para arrastrar el
mando virtual y frenar con un segundo dedo. El dedo que seguía apoyado
no pudo volver a iniciar el movimiento.

Se compararon capturas de 412 × 854 dp, 320 × 568 dp y 360 × 640 dp con
fuente al 180 %. La primera pasada partía **Cerrar** al abrir el mando y
mostraba en Droide el mensaje de una ruta anterior. La segunda pasó a una
etiqueta condensada y descartó ese texto viejo. La vista previa conserva su
aviso separado, incluso si el joystick está abierto.

Los tests JVM comprueban contraste, pan/zoom, escala, estado de controles,
proyección de un toque de la demo y cancelación de dedos. Las capturas no
prueban el estado de Bluetooth, la distancia de frenado, TalkBack en el
POCO ni los giros del robot físico. Para eso, seguí la
[prueba de piso](manual-validation.md).
