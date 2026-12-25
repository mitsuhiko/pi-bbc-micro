input.onGesture(Gesture.Shake, function () {
    basic.showNumber(randint(1, 6))
})
input.onButtonPressed(Button.A, function () {
    serial.writeLine("A pressed")
    basic.showIcon(IconNames.Happy)
})
basic.showIcon(IconNames.Heart)
serial.writeLine("ready")
